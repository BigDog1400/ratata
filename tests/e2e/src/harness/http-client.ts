import { performance } from 'node:perf_hooks';
import * as zlib from 'node:zlib';
import type { HttpExchangeDiagnostic } from '../tiers/types.js';

export type PublicKeyTransport = 'header' | 'bearer' | 'body' | 'query' | 'none';
export type RequestCompression = 'identity' | 'gzip' | 'zstd';

export type AdminAuth =
  | { readonly type: 'bearer'; readonly token: string }
  | { readonly type: 'cookie'; readonly cookieHeader?: string }
  | { readonly type: 'none' };

export interface ParsedCookie {
  readonly name: string;
  readonly value: string;
  readonly httpOnly: boolean;
  readonly secure: boolean;
  readonly sameSite?: string;
  readonly path?: string;
  readonly maxAge?: number;
  readonly expiresMs?: number;
  readonly raw: string;
}

export interface HttpResponse<T = unknown> {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: Headers;
  readonly rawBody: Uint8Array;
  readonly text: string;
  readonly json: T | undefined;
  readonly durationMs: number;
  readonly setCookies: readonly ParsedCookie[];
}

export interface RawRequestOptions {
  readonly query?: Readonly<Record<string, string | number | boolean | undefined>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: Uint8Array | string | Record<string, unknown> | readonly unknown[];
  readonly contentType?: string;
  readonly encoding?: RequestCompression;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly captureCookies?: boolean;
}

export interface PublicRequestOptions {
  readonly apiKey?: string;
  readonly keyTransport?: PublicKeyTransport;
  readonly encoding?: RequestCompression;
  readonly contentType?: 'application/json' | 'text/plain';
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

export interface ReplayIngestOptions {
  readonly apiKey?: string;
  readonly keyTransport?: 'header' | 'bearer' | 'query' | 'none';
  readonly contentType?:
    | 'application/vnd.ratata.rtrp+bin'
    | 'application/octet-stream'
    | 'text/plain';
  readonly idempotencyKey?: string;
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

function parseSetCookieHeader(raw: string): ParsedCookie | undefined {
  const parts = raw.split(';').map((part) => part.trim());
  const first = parts[0];
  if (first === undefined || first === '') {
    return undefined;
  }
  const eqIndex = first.indexOf('=');
  if (eqIndex <= 0) {
    return undefined;
  }
  const name = first.slice(0, eqIndex).trim();
  const value = first.slice(eqIndex + 1).trim();

  let httpOnly = false;
  let secure = false;
  let sameSite: string | undefined;
  let path: string | undefined;
  let maxAge: number | undefined;
  let expiresMs: number | undefined;

  for (let i = 1; i < parts.length; i++) {
    const attr = parts[i];
    if (attr === undefined || attr === '') {
      continue;
    }
    const attrEq = attr.indexOf('=');
    const attrName = (attrEq === -1 ? attr : attr.slice(0, attrEq)).trim().toLowerCase();
    const attrValue = attrEq === -1 ? '' : attr.slice(attrEq + 1).trim();

    if (attrName === 'httponly') {
      httpOnly = true;
    } else if (attrName === 'secure') {
      secure = true;
    } else if (attrName === 'samesite' && attrValue !== '') {
      sameSite = attrValue;
    } else if (attrName === 'path' && attrValue !== '') {
      path = attrValue;
    } else if (attrName === 'max-age' && attrValue !== '') {
      const parsed = Number.parseInt(attrValue, 10);
      if (!Number.isNaN(parsed)) {
        maxAge = parsed;
      }
    } else if (attrName === 'expires' && attrValue !== '') {
      const parsedMs = Date.parse(attrValue);
      if (!Number.isNaN(parsedMs)) {
        expiresMs = parsedMs;
      }
    }
  }

  return {
    name,
    value,
    httpOnly,
    secure,
    sameSite,
    path,
    maxAge,
    expiresMs,
    raw,
  };
}

export class CookieJar {
  private readonly cookies = new Map<string, ParsedCookie>();

  captureFromHeaders(headers: Headers): readonly ParsedCookie[] {
    const rawList = headers.getSetCookie();
    const parsed: ParsedCookie[] = [];
    const nowMs = Date.now();
    for (const raw of rawList) {
      const cookie = parseSetCookieHeader(raw);
      if (cookie !== undefined) {
        // Per RFC 6265 § 5.3, Max-Age takes precedence over Expires when both are present
        const expired =
          cookie.maxAge !== undefined
            ? cookie.maxAge <= 0
            : cookie.expiresMs !== undefined && cookie.expiresMs <= nowMs;
        if (expired) {
          this.cookies.delete(cookie.name);
        } else {
          this.cookies.set(cookie.name, cookie);
        }
        parsed.push(cookie);
      }
    }
    return parsed;
  }

  toCookieHeader(): string {
    const pairs: string[] = [];
    for (const cookie of this.cookies.values()) {
      pairs.push(`${cookie.name}=${cookie.value}`);
    }
    return pairs.join('; ');
  }

  get(name: string): ParsedCookie | undefined {
    return this.cookies.get(name);
  }

  hasAny(): boolean {
    return this.cookies.size > 0;
  }

  clear(): void {
    this.cookies.clear();
  }
}

function compressBody(rawBytes: Uint8Array, encoding: RequestCompression): Uint8Array {
  if (encoding === 'identity') {
    return rawBytes;
  }
  if (encoding === 'gzip') {
    return new Uint8Array(zlib.gzipSync(rawBytes));
  }
  return new Uint8Array(zlib.zstdCompressSync(rawBytes));
}

function safeParseJson<T>(text: string): T | undefined {
  const trimmed = text.trim();
  if (trimmed === '') {
    return undefined;
  }
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    return undefined;
  }
}

export class RatataHttpClient {
  readonly baseUrl: string;
  readonly cookieJar: CookieJar;
  private readonly defaultTimeoutMs: number;
  private readonly clientSignal?: AbortSignal;
  private lastExchange: HttpExchangeDiagnostic | undefined;

  constructor(
    baseUrl: string,
    options?: { readonly defaultTimeoutMs?: number; readonly signal?: AbortSignal },
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.cookieJar = new CookieJar();
    this.defaultTimeoutMs = options?.defaultTimeoutMs ?? 15_000;
    this.clientSignal = options?.signal;
  }

  getLastExchange(): HttpExchangeDiagnostic | undefined {
    return this.lastExchange;
  }

  private buildUrl(
    path: string,
    query?: Readonly<Record<string, string | number | boolean | undefined>>,
  ): string {
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    const url = new URL(`${this.baseUrl}${normalizedPath}`);
    if (query !== undefined) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined) {
          url.searchParams.set(key, String(value));
        }
      }
    }
    return url.toString();
  }

  private buildAdminHeaders(auth: AdminAuth): Record<string, string> {
    if (auth.type === 'bearer') {
      return { Authorization: `Bearer ${auth.token}` };
    }
    if (auth.type === 'cookie') {
      const header = auth.cookieHeader ?? this.cookieJar.toCookieHeader();
      return header !== '' ? { Cookie: header } : {};
    }
    return {};
  }

  async request<T = unknown>(
    method: string,
    path: string,
    options: RawRequestOptions = {},
  ): Promise<HttpResponse<T>> {
    const url = this.buildUrl(path, options.query);
    const headers = new Headers(options.headers);
    const encoding: RequestCompression = options.encoding ?? 'identity';

    let wireBody: Uint8Array | undefined;
    if (options.body !== undefined) {
      let rawBytes: Uint8Array;
      if (options.body instanceof Uint8Array) {
        rawBytes = options.body;
        if (!headers.has('content-type') && options.contentType !== undefined) {
          headers.set('content-type', options.contentType);
        }
      } else if (typeof options.body === 'string') {
        rawBytes = Buffer.from(options.body, 'utf8');
        if (!headers.has('content-type')) {
          headers.set('content-type', options.contentType ?? 'text/plain; charset=utf-8');
        }
      } else {
        rawBytes = Buffer.from(JSON.stringify(options.body), 'utf8');
        if (!headers.has('content-type')) {
          headers.set('content-type', options.contentType ?? 'application/json');
        }
      }

      wireBody = compressBody(rawBytes, encoding);
      if (encoding !== 'identity') {
        headers.set('content-encoding', encoding);
      }
    } else if (options.contentType !== undefined && !headers.has('content-type')) {
      headers.set('content-type', options.contentType);
    }

    const signals: AbortSignal[] = [
      AbortSignal.timeout(options.timeoutMs ?? this.defaultTimeoutMs),
    ];
    if (this.clientSignal !== undefined) {
      signals.push(this.clientSignal);
    }
    if (options.signal !== undefined) {
      signals.push(options.signal);
    }
    const mergedSignal = AbortSignal.any(signals);

    const started = performance.now();
    this.lastExchange = { method, url };

    const fetchInit: RequestInit = {
      method,
      headers,
      signal: mergedSignal,
      redirect: 'manual',
    };
    if (wireBody !== undefined) {
      fetchInit.body = Buffer.from(
        wireBody.buffer,
        wireBody.byteOffset,
        wireBody.byteLength,
      );
    }

    const res = await fetch(url, fetchInit);
    const arrayBuffer = await res.arrayBuffer();
    const durationMs = performance.now() - started;
    const rawBody = new Uint8Array(arrayBuffer);
    const text = new TextDecoder('utf-8', { fatal: false }).decode(rawBody);
    const json = safeParseJson<T>(text);
    const setCookies =
      options.captureCookies === false ? [] : this.cookieJar.captureFromHeaders(res.headers);

    this.lastExchange = {
      method,
      url,
      status: res.status,
      durationMs,
      responseSnippet: text.slice(0, 512),
    };

    return {
      status: res.status,
      ok: res.ok,
      headers: res.headers,
      rawBody,
      text,
      json,
      durationMs,
      setCookies,
    };
  }

  // ---------------------------------------------------------------------------
  // Unauthenticated Health & Embedded SPA Routes
  // ---------------------------------------------------------------------------

  healthz(): Promise<HttpResponse<{ readonly status: string }>> {
    return this.request('GET', '/healthz');
  }

  getPath(path: string, headers?: Readonly<Record<string, string>>): Promise<HttpResponse> {
    return this.request('GET', path, { headers });
  }

  // ---------------------------------------------------------------------------
  // Public Write & Flag Evaluation Routes (/api/v1/*)
  // ---------------------------------------------------------------------------

  private postPublicJson<T = unknown>(
    path: string,
    payload: Record<string, unknown>,
    opts: PublicRequestOptions = {},
  ): Promise<HttpResponse<T>> {
    const transport: PublicKeyTransport = opts.keyTransport ?? (opts.apiKey !== undefined ? 'header' : 'none');
    const headers: Record<string, string> = { ...(opts.extraHeaders ?? {}) };
    const query: Record<string, string> = {};
    let bodyPayload: Record<string, unknown> = { ...payload };

    if (opts.apiKey !== undefined) {
      if (transport === 'header') {
        headers['X-Ratata-Api-Key'] = opts.apiKey;
      } else if (transport === 'bearer') {
        headers['Authorization'] = `Bearer ${opts.apiKey}`;
      } else if (transport === 'body') {
        bodyPayload = { ...bodyPayload, api_key: opts.apiKey };
      } else if (transport === 'query') {
        query['api_key'] = opts.apiKey;
      }
    }

    return this.request<T>('POST', path, {
      query,
      headers,
      body: bodyPayload,
      contentType: opts.contentType ?? 'application/json',
      encoding: opts.encoding ?? 'identity',
      timeoutMs: opts.timeoutMs,
    });
  }

  capture<T = unknown>(
    payload: Record<string, unknown>,
    opts?: PublicRequestOptions,
  ): Promise<HttpResponse<T>> {
    return this.postPublicJson<T>('/api/v1/capture', payload, opts);
  }

  batch<T = unknown>(
    payload: Record<string, unknown>,
    opts?: PublicRequestOptions,
  ): Promise<HttpResponse<T>> {
    return this.postPublicJson<T>('/api/v1/batch', payload, opts);
  }

  evaluateFlags<T = unknown>(
    payload: Record<string, unknown>,
    opts?: PublicRequestOptions,
  ): Promise<HttpResponse<T>> {
    return this.postPublicJson<T>('/api/v1/flags/evaluate', payload, opts);
  }

  ingestReplay<T = unknown>(
    rtrpBytes: Uint8Array,
    opts: ReplayIngestOptions = {},
  ): Promise<HttpResponse<T>> {
    const transport = opts.keyTransport ?? (opts.apiKey !== undefined ? 'header' : 'none');
    const headers: Record<string, string> = { ...(opts.extraHeaders ?? {}) };
    const query: Record<string, string> = {};

    if (opts.apiKey !== undefined) {
      if (transport === 'header') {
        headers['X-Ratata-Api-Key'] = opts.apiKey;
      } else if (transport === 'bearer') {
        headers['Authorization'] = `Bearer ${opts.apiKey}`;
      } else if (transport === 'query') {
        query['api_key'] = opts.apiKey;
      }
    }
    if (opts.idempotencyKey !== undefined) {
      headers['Idempotency-Key'] = opts.idempotencyKey;
    }

    return this.request<T>('POST', '/api/v1/replay/ingest', {
      query,
      headers,
      body: rtrpBytes,
      contentType: opts.contentType ?? 'application/vnd.ratata.rtrp+bin',
      timeoutMs: opts.timeoutMs,
    });
  }

  // ---------------------------------------------------------------------------
  // Authentication Routes (/api/auth/*)
  // ---------------------------------------------------------------------------

  authSetup<T = unknown>(email: string, password: string): Promise<HttpResponse<T>> {
    return this.request<T>('POST', '/api/auth/setup', {
      body: { email, password },
    });
  }

  authLogin<T = unknown>(email: string, password: string): Promise<HttpResponse<T>> {
    return this.request<T>('POST', '/api/auth/login', {
      body: { email, password },
    });
  }

  authLogout<T = unknown>(auth: AdminAuth = { type: 'cookie' }): Promise<HttpResponse<T>> {
    return this.request<T>('POST', '/api/auth/logout', {
      headers: this.buildAdminHeaders(auth),
    });
  }

  authMe<T = unknown>(auth: AdminAuth = { type: 'cookie' }): Promise<HttpResponse<T>> {
    return this.request<T>('GET', '/api/auth/me', {
      headers: this.buildAdminHeaders(auth),
    });
  }

  // ---------------------------------------------------------------------------
  // Admin Projects & API Keys (/api/admin/projects*)
  // ---------------------------------------------------------------------------

  listProjects<T = unknown>(auth: AdminAuth): Promise<HttpResponse<T>> {
    return this.request<T>('GET', '/api/admin/projects', {
      headers: this.buildAdminHeaders(auth),
    });
  }

  createProject<T = unknown>(
    body: Record<string, unknown>,
    auth: AdminAuth,
  ): Promise<HttpResponse<T>> {
    return this.request<T>('POST', '/api/admin/projects', {
      headers: this.buildAdminHeaders(auth),
      body,
    });
  }

  listKeys<T = unknown>(projectId: string, auth: AdminAuth): Promise<HttpResponse<T>> {
    return this.request<T>('GET', `/api/admin/projects/${encodeURIComponent(projectId)}/keys`, {
      headers: this.buildAdminHeaders(auth),
    });
  }

  createKey<T = unknown>(
    projectId: string,
    body: Record<string, unknown>,
    auth: AdminAuth,
  ): Promise<HttpResponse<T>> {
    return this.request<T>('POST', `/api/admin/projects/${encodeURIComponent(projectId)}/keys`, {
      headers: this.buildAdminHeaders(auth),
      body,
    });
  }

  deleteKey<T = unknown>(
    projectId: string,
    keyId: string,
    auth: AdminAuth,
  ): Promise<HttpResponse<T>> {
    return this.request<T>(
      'DELETE',
      `/api/admin/projects/${encodeURIComponent(projectId)}/keys/${encodeURIComponent(keyId)}`,
      {
        headers: this.buildAdminHeaders(auth),
      },
    );
  }

  // ---------------------------------------------------------------------------
  // Admin Product Analytics (/api/admin/projects/:pid/analytics/*, funnels, retention, cohorts)
  // ---------------------------------------------------------------------------

  getOverview<T = unknown>(
    projectId: string,
    auth: AdminAuth,
    query?: Readonly<Record<string, string | number | boolean | undefined>>,
  ): Promise<HttpResponse<T>> {
    return this.request<T>(
      'GET',
      `/api/admin/projects/${encodeURIComponent(projectId)}/analytics/overview`,
      { headers: this.buildAdminHeaders(auth), query },
    );
  }

  getTrends<T = unknown>(
    projectId: string,
    auth: AdminAuth,
    query?: Readonly<Record<string, string | number | boolean | undefined>>,
  ): Promise<HttpResponse<T>> {
    return this.request<T>(
      'GET',
      `/api/admin/projects/${encodeURIComponent(projectId)}/analytics/trends`,
      { headers: this.buildAdminHeaders(auth), query },
    );
  }

  getAcquisition<T = unknown>(
    projectId: string,
    auth: AdminAuth,
    query?: Readonly<Record<string, string | number | boolean | undefined>>,
  ): Promise<HttpResponse<T>> {
    return this.request<T>(
      'GET',
      `/api/admin/projects/${encodeURIComponent(projectId)}/analytics/acquisition`,
      { headers: this.buildAdminHeaders(auth), query },
    );
  }

  queryFunnels<T = unknown>(
    projectId: string,
    body: Record<string, unknown>,
    auth: AdminAuth,
    opts?: { readonly timeoutMs?: number },
  ): Promise<HttpResponse<T>> {
    return this.request<T>(
      'POST',
      `/api/admin/projects/${encodeURIComponent(projectId)}/analytics/funnels`,
      { headers: this.buildAdminHeaders(auth), body, timeoutMs: opts?.timeoutMs },
    );
  }

  queryRetention<T = unknown>(
    projectId: string,
    body: Record<string, unknown>,
    auth: AdminAuth,
    opts?: { readonly timeoutMs?: number },
  ): Promise<HttpResponse<T>> {
    return this.request<T>(
      'POST',
      `/api/admin/projects/${encodeURIComponent(projectId)}/analytics/retention`,
      { headers: this.buildAdminHeaders(auth), body, timeoutMs: opts?.timeoutMs },
    );
  }

  listCohorts<T = unknown>(projectId: string, auth: AdminAuth): Promise<HttpResponse<T>> {
    return this.request<T>(
      'GET',
      `/api/admin/projects/${encodeURIComponent(projectId)}/cohorts`,
      { headers: this.buildAdminHeaders(auth) },
    );
  }

  createCohort<T = unknown>(
    projectId: string,
    body: Record<string, unknown>,
    auth: AdminAuth,
  ): Promise<HttpResponse<T>> {
    return this.request<T>(
      'POST',
      `/api/admin/projects/${encodeURIComponent(projectId)}/cohorts`,
      { headers: this.buildAdminHeaders(auth), body },
    );
  }

  deleteCohort<T = unknown>(
    projectId: string,
    cohortId: string,
    auth: AdminAuth,
  ): Promise<HttpResponse<T>> {
    return this.request<T>(
      'DELETE',
      `/api/admin/projects/${encodeURIComponent(projectId)}/cohorts/${encodeURIComponent(cohortId)}`,
      { headers: this.buildAdminHeaders(auth) },
    );
  }

  // ---------------------------------------------------------------------------
  // Admin Explorer (Events, Persons, Groups)
  // ---------------------------------------------------------------------------

  listEvents<T = unknown>(
    projectId: string,
    auth: AdminAuth,
    query?: Readonly<Record<string, string | number | boolean | undefined>>,
  ): Promise<HttpResponse<T>> {
    return this.request<T>(
      'GET',
      `/api/admin/projects/${encodeURIComponent(projectId)}/events`,
      { headers: this.buildAdminHeaders(auth), query },
    );
  }

  listPersons<T = unknown>(
    projectId: string,
    auth: AdminAuth,
    query?: Readonly<Record<string, string | number | boolean | undefined>>,
  ): Promise<HttpResponse<T>> {
    return this.request<T>(
      'GET',
      `/api/admin/projects/${encodeURIComponent(projectId)}/persons`,
      { headers: this.buildAdminHeaders(auth), query },
    );
  }

  getPerson<T = unknown>(
    projectId: string,
    personId: string,
    auth: AdminAuth,
  ): Promise<HttpResponse<T>> {
    return this.request<T>(
      'GET',
      `/api/admin/projects/${encodeURIComponent(projectId)}/persons/${encodeURIComponent(personId)}`,
      { headers: this.buildAdminHeaders(auth) },
    );
  }

  listGroups<T = unknown>(
    projectId: string,
    auth: AdminAuth,
    query?: Readonly<Record<string, string | number | boolean | undefined>>,
  ): Promise<HttpResponse<T>> {
    return this.request<T>(
      'GET',
      `/api/admin/projects/${encodeURIComponent(projectId)}/groups`,
      { headers: this.buildAdminHeaders(auth), query },
    );
  }

  // ---------------------------------------------------------------------------
  // Admin Feature Flags & A/B Experiments
  // ---------------------------------------------------------------------------

  listFlags<T = unknown>(projectId: string, auth: AdminAuth): Promise<HttpResponse<T>> {
    return this.request<T>(
      'GET',
      `/api/admin/projects/${encodeURIComponent(projectId)}/flags`,
      { headers: this.buildAdminHeaders(auth) },
    );
  }

  createFlag<T = unknown>(
    projectId: string,
    body: Record<string, unknown>,
    auth: AdminAuth,
  ): Promise<HttpResponse<T>> {
    return this.request<T>(
      'POST',
      `/api/admin/projects/${encodeURIComponent(projectId)}/flags`,
      { headers: this.buildAdminHeaders(auth), body },
    );
  }

  updateFlag<T = unknown>(
    projectId: string,
    flagId: string,
    body: Record<string, unknown>,
    auth: AdminAuth,
  ): Promise<HttpResponse<T>> {
    return this.request<T>(
      'PATCH',
      `/api/admin/projects/${encodeURIComponent(projectId)}/flags/${encodeURIComponent(flagId)}`,
      { headers: this.buildAdminHeaders(auth), body },
    );
  }

  deleteFlag<T = unknown>(
    projectId: string,
    flagId: string,
    auth: AdminAuth,
  ): Promise<HttpResponse<T>> {
    return this.request<T>(
      'DELETE',
      `/api/admin/projects/${encodeURIComponent(projectId)}/flags/${encodeURIComponent(flagId)}`,
      { headers: this.buildAdminHeaders(auth) },
    );
  }

  listExperiments<T = unknown>(projectId: string, auth: AdminAuth): Promise<HttpResponse<T>> {
    return this.request<T>(
      'GET',
      `/api/admin/projects/${encodeURIComponent(projectId)}/experiments`,
      { headers: this.buildAdminHeaders(auth) },
    );
  }

  createExperiment<T = unknown>(
    projectId: string,
    body: Record<string, unknown>,
    auth: AdminAuth,
  ): Promise<HttpResponse<T>> {
    return this.request<T>(
      'POST',
      `/api/admin/projects/${encodeURIComponent(projectId)}/experiments`,
      { headers: this.buildAdminHeaders(auth), body },
    );
  }

  updateExperiment<T = unknown>(
    projectId: string,
    experimentId: string,
    body: Record<string, unknown>,
    auth: AdminAuth,
  ): Promise<HttpResponse<T>> {
    return this.request<T>(
      'PATCH',
      `/api/admin/projects/${encodeURIComponent(projectId)}/experiments/${encodeURIComponent(experimentId)}`,
      { headers: this.buildAdminHeaders(auth), body },
    );
  }

  deleteExperiment<T = unknown>(
    projectId: string,
    experimentId: string,
    auth: AdminAuth,
  ): Promise<HttpResponse<T>> {
    return this.request<T>(
      'DELETE',
      `/api/admin/projects/${encodeURIComponent(projectId)}/experiments/${encodeURIComponent(experimentId)}`,
      { headers: this.buildAdminHeaders(auth) },
    );
  }

  getExperimentResults<T = unknown>(
    projectId: string,
    experimentId: string,
    auth: AdminAuth,
    query?: Readonly<Record<string, string | number | boolean | undefined>>,
  ): Promise<HttpResponse<T>> {
    return this.request<T>(
      'GET',
      `/api/admin/projects/${encodeURIComponent(projectId)}/experiments/${encodeURIComponent(experimentId)}/results`,
      { headers: this.buildAdminHeaders(auth), query },
    );
  }

  // ---------------------------------------------------------------------------
  // Admin External PostgreSQL Warehouse Sync
  // ---------------------------------------------------------------------------

  listWarehouseSources<T = unknown>(projectId: string, auth: AdminAuth): Promise<HttpResponse<T>> {
    return this.request<T>(
      'GET',
      `/api/admin/projects/${encodeURIComponent(projectId)}/warehouse/sources`,
      { headers: this.buildAdminHeaders(auth) },
    );
  }

  createWarehouseSource<T = unknown>(
    projectId: string,
    body: Record<string, unknown>,
    auth: AdminAuth,
  ): Promise<HttpResponse<T>> {
    return this.request<T>(
      'POST',
      `/api/admin/projects/${encodeURIComponent(projectId)}/warehouse/sources`,
      { headers: this.buildAdminHeaders(auth), body },
    );
  }

  updateWarehouseSource<T = unknown>(
    projectId: string,
    sourceId: string,
    body: Record<string, unknown>,
    auth: AdminAuth,
  ): Promise<HttpResponse<T>> {
    return this.request<T>(
      'PATCH',
      `/api/admin/projects/${encodeURIComponent(projectId)}/warehouse/sources/${encodeURIComponent(sourceId)}`,
      { headers: this.buildAdminHeaders(auth), body },
    );
  }

  deleteWarehouseSource<T = unknown>(
    projectId: string,
    sourceId: string,
    auth: AdminAuth,
  ): Promise<HttpResponse<T>> {
    return this.request<T>(
      'DELETE',
      `/api/admin/projects/${encodeURIComponent(projectId)}/warehouse/sources/${encodeURIComponent(sourceId)}`,
      { headers: this.buildAdminHeaders(auth) },
    );
  }

  triggerWarehouseSync<T = unknown>(
    projectId: string,
    sourceId: string,
    auth: AdminAuth,
    body?: Record<string, unknown>,
    opts?: { readonly timeoutMs?: number },
  ): Promise<HttpResponse<T>> {
    return this.request<T>(
      'POST',
      `/api/admin/projects/${encodeURIComponent(projectId)}/warehouse/sources/${encodeURIComponent(sourceId)}/sync`,
      { headers: this.buildAdminHeaders(auth), body, timeoutMs: opts?.timeoutMs },
    );
  }

  listWarehouseTables<T = unknown>(projectId: string, auth: AdminAuth): Promise<HttpResponse<T>> {
    return this.request<T>(
      'GET',
      `/api/admin/projects/${encodeURIComponent(projectId)}/warehouse/tables`,
      { headers: this.buildAdminHeaders(auth) },
    );
  }

  // ---------------------------------------------------------------------------
  // Admin Session Replays
  // ---------------------------------------------------------------------------

  listReplays<T = unknown>(
    projectId: string,
    auth: AdminAuth,
    query?: Readonly<Record<string, string | number | boolean | undefined>>,
  ): Promise<HttpResponse<T>> {
    return this.request<T>(
      'GET',
      `/api/admin/projects/${encodeURIComponent(projectId)}/replays`,
      { headers: this.buildAdminHeaders(auth), query },
    );
  }

  getReplayMeta<T = unknown>(
    projectId: string,
    sessionId: string,
    auth: AdminAuth,
  ): Promise<HttpResponse<T>> {
    return this.request<T>(
      'GET',
      `/api/admin/projects/${encodeURIComponent(projectId)}/replays/${encodeURIComponent(sessionId)}/meta`,
      { headers: this.buildAdminHeaders(auth) },
    );
  }

  getReplayStream(
    projectId: string,
    sessionId: string,
    auth: AdminAuth,
    query?: Readonly<Record<string, string | number | boolean | undefined>>,
  ): Promise<HttpResponse<undefined>> {
    return this.request<undefined>(
      'GET',
      `/api/admin/projects/${encodeURIComponent(projectId)}/replays/${encodeURIComponent(sessionId)}/stream`,
      { headers: this.buildAdminHeaders(auth), query },
    );
  }

  getReplayEvents<T = unknown>(
    projectId: string,
    sessionId: string,
    auth: AdminAuth,
    query?: Readonly<Record<string, string | number | boolean | undefined>>,
  ): Promise<HttpResponse<T>> {
    return this.request<T>(
      'GET',
      `/api/admin/projects/${encodeURIComponent(projectId)}/replays/${encodeURIComponent(sessionId)}/events`,
      { headers: this.buildAdminHeaders(auth), query },
    );
  }

  // ---------------------------------------------------------------------------
  // Admin Read-Only SQL Console
  // ---------------------------------------------------------------------------

  runSqlQuery<T = unknown>(
    projectId: string,
    body: {
      readonly sql: string;
      readonly params?: readonly unknown[];
      readonly limit?: number;
    },
    auth: AdminAuth,
  ): Promise<HttpResponse<T>> {
    return this.request<T>(
      'POST',
      `/api/admin/projects/${encodeURIComponent(projectId)}/sql/query`,
      { headers: this.buildAdminHeaders(auth), body },
    );
  }

  getSqlSchema<T = unknown>(projectId: string, auth: AdminAuth): Promise<HttpResponse<T>> {
    return this.request<T>(
      'GET',
      `/api/admin/projects/${encodeURIComponent(projectId)}/sql/schema`,
      { headers: this.buildAdminHeaders(auth) },
    );
  }

  // ---------------------------------------------------------------------------
  // Admin Backups & Server Health/Cost Telemetry
  // ---------------------------------------------------------------------------

  runBackup<T = unknown>(
    auth: AdminAuth,
    opts?: { readonly timeoutMs?: number },
  ): Promise<HttpResponse<T>> {
    return this.request<T>('POST', '/api/admin/backups/run', {
      headers: this.buildAdminHeaders(auth),
      timeoutMs: opts?.timeoutMs,
    });
  }

  listBackups<T = unknown>(auth: AdminAuth): Promise<HttpResponse<T>> {
    return this.request<T>('GET', '/api/admin/backups', {
      headers: this.buildAdminHeaders(auth),
    });
  }

  getAdminHealth<T = unknown>(auth: AdminAuth): Promise<HttpResponse<T>> {
    return this.request<T>('GET', '/api/admin/health', {
      headers: this.buildAdminHeaders(auth),
    });
  }
}
