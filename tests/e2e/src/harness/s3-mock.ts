import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

export type S3AuthMode = 'validate-format' | 'verify-signature' | 'none';

export type S3Operation =
  | 'PUT'
  | 'GET'
  | 'HEAD'
  | 'DELETE'
  | 'LIST'
  | 'LIFECYCLE_PUT'
  | 'LIFECYCLE_GET'
  | 'BUCKET_PUT'
  | 'BUCKET_HEAD'
  | 'MULTIPART'
  | 'ANY';

export interface S3MockOptions {
  readonly host?: string;
  readonly port?: number;
  readonly accessKeyId?: string;
  readonly secretAccessKey?: string;
  readonly region?: string;
  readonly strictRegion?: boolean;
  readonly authMode?: S3AuthMode;
  readonly autoCreateBuckets?: boolean;
  readonly initialBuckets?: readonly string[];
  readonly virtualHostSuffixes?: readonly string[];
  readonly maxRequestLog?: number;
}

export interface S3StoredObject {
  readonly bucket: string;
  readonly key: string;
  readonly body: Buffer;
  readonly size: number;
  readonly etag: string;
  readonly contentType: string;
  readonly contentEncoding?: string;
  readonly lastModified: Date;
  readonly metadata: Readonly<Record<string, string>>;
}

export interface S3LifecycleRule {
  readonly id?: string;
  readonly prefix: string;
  readonly status: string;
  readonly expirationDays?: number;
}

export interface S3FaultRule {
  readonly operation: S3Operation;
  readonly statusCode: number;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly keyPrefix?: string;
  remaining: number;
  readonly retryAfterSeconds?: number;
  readonly delayMs?: number;
  readonly beforeAuth?: boolean;
}

export interface S3RequestLogEntry {
  readonly timestampMs: number;
  readonly method: string;
  readonly operation: S3Operation;
  readonly bucket: string;
  readonly key: string;
  readonly statusCode: number;
  readonly rangeHeader?: string;
  readonly requestBytes: number;
  readonly responseBytes: number;
}

export interface S3MockStats {
  readonly putCount: number;
  readonly getCount: number;
  readonly rangeGetCount: number;
  readonly headCount: number;
  readonly deleteCount: number;
  readonly listCount: number;
  readonly lifecyclePutCount: number;
  readonly lifecycleGetCount: number;
  readonly bucketPutCount: number;
  readonly bucketHeadCount: number;
  readonly authFailureCount: number;
  readonly faultInjectedCount: number;
  readonly bytesUploaded: number;
  readonly bytesDownloaded: number;
  readonly totalStoredBytes: number;
  readonly requestLog: readonly S3RequestLogEntry[];
}

export interface SignS3RequestInput {
  readonly method: string;
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: Uint8Array | Buffer | string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly region?: string;
  readonly service?: string;
  readonly unsignedPayload?: boolean;
  readonly amzDate?: string;
}

interface MultipartUploadState {
  readonly uploadId: string;
  readonly bucket: string;
  readonly key: string;
  readonly contentType: string;
  readonly contentEncoding?: string;
  readonly metadata: Record<string, string>;
  readonly parts: Map<number, Buffer>;
}

interface BucketState {
  readonly objects: Map<string, S3StoredObject>;
  lifecycleXml: string | undefined;
  lifecycleRules: S3LifecycleRule[];
  readonly multipartUploads: Map<string, MultipartUploadState>;
}

interface ParsedRoute {
  readonly bucket: string;
  readonly key: string;
  readonly rawPath: string;
  readonly rawQuery: string;
  readonly queryParams: URLSearchParams;
}

const S3_XMLNS = 'http://s3.amazonaws.com/doc/2006-03-01/';

const STREAMING_CONTENT_SHA256 = new Set([
  'STREAMING-AWS4-HMAC-SHA256-PAYLOAD',
  'STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER',
  'STREAMING-AWS4-ECDSA-P256-SHA256-PAYLOAD',
  'STREAMING-AWS4-ECDSA-P256-SHA256-PAYLOAD-TRAILER',
  'STREAMING-UNSIGNED-PAYLOAD-TRAILER',
]);

function sha256Hex(data: Uint8Array | Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function md5Hex(data: Uint8Array | Buffer): string {
  return createHash('md5').update(data).digest('hex');
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function hmacSha256Hex(key: Buffer | string, data: string): string {
  return createHmac('sha256', key).update(data, 'utf8').digest('hex');
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

function xmlEscape(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function xmlUnescape(input: string): string {
  return input
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function decodePercentOnce(value: string): string {
  return decodeURIComponent(value);
}

function buildCanonicalUri(rawPath: string): string {
  if (rawPath === '' || rawPath === '/') {
    return '/';
  }
  const segments = rawPath.split('/');
  const encoded = segments.map((seg) => encodeRfc3986(decodePercentOnce(seg)));
  const joined = encoded.join('/');
  return joined.startsWith('/') ? joined : `/${joined}`;
}

function buildCanonicalQuery(rawQuery: string, excludeSignature: boolean): string {
  if (rawQuery === '') {
    return '';
  }
  const pairs: Array<readonly [string, string]> = [];
  for (const part of rawQuery.split('&')) {
    if (part === '') {
      continue;
    }
    const eq = part.indexOf('=');
    const rawK = eq === -1 ? part : part.slice(0, eq);
    const rawV = eq === -1 ? '' : part.slice(eq + 1);
    const decodedK = decodePercentOnce(rawK);
    if (excludeSignature && decodedK === 'X-Amz-Signature') {
      continue;
    }
    const decodedV = decodePercentOnce(rawV);
    pairs.push([encodeRfc3986(decodedK), encodeRfc3986(decodedV)]);
  }
  pairs.sort((a, b) => {
    if (a[0] < b[0]) return -1;
    if (a[0] > b[0]) return 1;
    if (a[1] < b[1]) return -1;
    if (a[1] > b[1]) return 1;
    return 0;
  });
  return pairs.map(([k, v]) => `${k}=${v}`).join('&');
}

function normalizeHeaderValue(raw: string | string[] | undefined): string {
  if (raw === undefined) {
    return '';
  }
  const str = Array.isArray(raw) ? raw.join(',') : raw;
  return str.trim().replace(/[ \t]+/g, ' ');
}

function formatAmzDate(date: Date): string {
  const iso = date.toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
}

export function signS3Request(input: SignS3RequestInput): Record<string, string> {
  const url = new URL(input.url);
  const method = input.method.toUpperCase();
  const region = input.region ?? 'auto';
  const service = input.service ?? 's3';
  const amzDate = input.amzDate ?? formatAmzDate(new Date());
  const dateStamp = amzDate.slice(0, 8);

  const bodyBytes =
    input.body === undefined
      ? Buffer.alloc(0)
      : typeof input.body === 'string'
        ? Buffer.from(input.body, 'utf8')
        : Buffer.from(input.body.buffer, input.body.byteOffset, input.body.byteLength);

  const contentSha256 = input.unsignedPayload ? 'UNSIGNED-PAYLOAD' : sha256Hex(bodyBytes);

  const lowerHeaders = new Map<string, string>();
  const outputHeaders: Record<string, string> = {};

  if (input.headers !== undefined) {
    for (const [key, val] of Object.entries(input.headers)) {
      const lower = key.toLowerCase();
      lowerHeaders.set(lower, normalizeHeaderValue(val));
      outputHeaders[key] = val;
    }
  }

  if (!lowerHeaders.has('host')) {
    lowerHeaders.set('host', url.host);
  }
  lowerHeaders.set('x-amz-date', amzDate);
  lowerHeaders.set('x-amz-content-sha256', contentSha256);

  outputHeaders['x-amz-date'] = amzDate;
  outputHeaders['x-amz-content-sha256'] = contentSha256;

  const sortedHeaderNames = [...lowerHeaders.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const canonicalHeaders = sortedHeaderNames
    .map((h) => `${h}:${lowerHeaders.get(h) ?? ''}\n`)
    .join('');
  const signedHeaders = sortedHeaderNames.join(';');

  const rawQuery = url.search.startsWith('?') ? url.search.slice(1) : url.search;
  const canonicalUri = buildCanonicalUri(url.pathname);
  const canonicalQuery = buildCanonicalQuery(rawQuery, false);

  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    contentSha256,
  ].join('\n');

  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${input.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = hmacSha256Hex(kSigning, stringToSign);

  outputHeaders['Authorization'] =
    `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return outputHeaders;
}

export function parseHttpRangeHeader(
  rangeHeader: string,
  totalLength: number,
): { readonly ok: true; readonly start: number; readonly end: number } | { readonly ok: false } {
  const trimmed = rangeHeader.trim();
  const match = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (match === null) {
    return { ok: false };
  }
  const rawStart = match[1] ?? '';
  const rawEnd = match[2] ?? '';
  if (rawStart === '' && rawEnd === '') {
    return { ok: false };
  }
  if (totalLength <= 0) {
    return { ok: false };
  }

  if (rawStart !== '' && rawEnd !== '') {
    const start = Number.parseInt(rawStart, 10);
    const requestedEnd = Number.parseInt(rawEnd, 10);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(requestedEnd)) {
      return { ok: false };
    }
    if (start > requestedEnd || start >= totalLength) {
      return { ok: false };
    }
    return { ok: true, start, end: Math.min(requestedEnd, totalLength - 1) };
  }

  if (rawStart !== '' && rawEnd === '') {
    const start = Number.parseInt(rawStart, 10);
    if (!Number.isSafeInteger(start) || start >= totalLength) {
      return { ok: false };
    }
    return { ok: true, start, end: totalLength - 1 };
  }

  // Suffix range: bytes=-N
  const suffix = Number.parseInt(rawEnd, 10);
  if (!Number.isSafeInteger(suffix) || suffix <= 0) {
    return { ok: false };
  }
  const start = Math.max(0, totalLength - suffix);
  return { ok: true, start, end: totalLength - 1 };
}

function decodeAwsChunkedBody(wireBody: Buffer): Buffer {
  const chunks: Buffer[] = [];
  let pos = 0;
  let sawTerminator = false;

  while (pos < wireBody.length) {
    const crlfIdx = wireBody.indexOf('\r\n', pos);
    if (crlfIdx === -1) {
      throw new Error('Malformed aws-chunked framing: missing CRLF after chunk size');
    }
    const headerLine = wireBody.subarray(pos, crlfIdx).toString('ascii');
    const semiIdx = headerLine.indexOf(';');
    const hexLen = (semiIdx === -1 ? headerLine : headerLine.slice(0, semiIdx)).trim();
    if (!/^[0-9a-fA-F]+$/.test(hexLen)) {
      throw new Error(`Malformed aws-chunked chunk size: "${hexLen}"`);
    }
    const chunkLen = Number.parseInt(hexLen, 16);
    if (!Number.isSafeInteger(chunkLen) || chunkLen < 0) {
      throw new Error(`Malformed aws-chunked chunk size: "${hexLen}"`);
    }
    pos = crlfIdx + 2;
    if (chunkLen === 0) {
      sawTerminator = true;
      break;
    }
    if (pos + chunkLen > wireBody.length) {
      throw new Error('Malformed aws-chunked framing: truncated chunk payload');
    }
    chunks.push(wireBody.subarray(pos, pos + chunkLen));
    pos += chunkLen;
    if (wireBody[pos] === 0x0d && wireBody[pos + 1] === 0x0a) {
      pos += 2;
    } else {
      throw new Error('Malformed aws-chunked framing: missing trailing CRLF after chunk payload');
    }
  }

  if (!sawTerminator) {
    throw new Error('Malformed aws-chunked framing: missing 0-length terminator chunk');
  }

  return Buffer.concat(chunks);
}

function parseLifecycleRules(xml: string): S3LifecycleRule[] {
  const rules: S3LifecycleRule[] = [];
  const ruleRe = /<Rule\b[^>]*>([\s\S]*?)<\/Rule>/gi;
  let match: RegExpExecArray | null;

  while ((match = ruleRe.exec(xml)) !== null) {
    const body = match[1] ?? '';
    const idMatch = /<ID>([\s\S]*?)<\/ID>/i.exec(body);
    const statusMatch = /<Status>([\s\S]*?)<\/Status>/i.exec(body);
    const expMatch = /<Expiration\b[^>]*>[\s\S]*?<Days>\s*(\d+)\s*<\/Days>[\s\S]*?<\/Expiration>/i.exec(body);

    // Support both S3 v2 (<Filter><And><Prefix> or <Filter><Prefix>) and S3 v1 (<Prefix>)
    const filterMatch = /<Filter\b[^>]*>([\s\S]*?)<\/Filter>/i.exec(body);
    let prefix = '';
    if (filterMatch !== null) {
      const prefixInFilter = /<Prefix>([\s\S]*?)<\/Prefix>/i.exec(filterMatch[1] ?? '');
      if (prefixInFilter !== null) {
        prefix = xmlUnescape(prefixInFilter[1] ?? '');
      }
    } else {
      const topPrefix = /<Prefix>([\s\S]*?)<\/Prefix>/i.exec(body);
      if (topPrefix !== null) {
        prefix = xmlUnescape(topPrefix[1] ?? '');
      }
    }

    const expirationDays =
      expMatch !== null && expMatch[1] !== undefined
        ? Number.parseInt(expMatch[1], 10)
        : undefined;

    rules.push({
      id: idMatch !== null && idMatch[1] !== undefined ? xmlUnescape(idMatch[1].trim()) : undefined,
      prefix,
      status: statusMatch !== null && statusMatch[1] !== undefined ? statusMatch[1].trim() : 'Enabled',
      expirationDays,
    });
  }

  return rules;
}

function defaultErrorCodeForStatus(status: number): string {
  if (status === 429) return 'SlowDown';
  if (status === 503) return 'ServiceUnavailable';
  if (status === 403) return 'AccessDenied';
  if (status === 404) return 'NoSuchKey';
  return 'InternalError';
}

function safeDecodeKeyPath(rawKey: string): string {
  return rawKey
    .split('/')
    .map((segment) => decodeURIComponent(segment))
    .join('/');
}

function readRequestBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class S3MockServer {
  readonly host: string;
  readonly port: number;
  readonly endpoint: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly region: string;

  private readonly server: http.Server;
  private readonly strictRegion: boolean;
  private readonly authMode: S3AuthMode;
  private readonly autoCreateBuckets: boolean;
  private readonly virtualHostSuffixes: readonly string[];
  private readonly maxRequestLog: number;

  private readonly buckets = new Map<string, BucketState>();
  private readonly faults: S3FaultRule[] = [];
  private readonly requestLog: S3RequestLogEntry[] = [];

  private requestSeq = 0;
  private closed = false;

  private putCount = 0;
  private getCount = 0;
  private rangeGetCount = 0;
  private headCount = 0;
  private deleteCount = 0;
  private listCount = 0;
  private lifecyclePutCount = 0;
  private lifecycleGetCount = 0;
  private bucketPutCount = 0;
  private bucketHeadCount = 0;
  private authFailureCount = 0;
  private faultInjectedCount = 0;
  private bytesUploaded = 0;
  private bytesDownloaded = 0;

  private constructor(
    server: http.Server,
    host: string,
    port: number,
    options: S3MockOptions,
  ) {
    this.server = server;
    this.host = host;
    this.port = port;
    this.endpoint = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`;
    this.accessKeyId = options.accessKeyId ?? 'ratata-e2e-access-key';
    this.secretAccessKey = options.secretAccessKey ?? 'ratata-e2e-secret-key';
    this.region = options.region ?? 'auto';
    this.strictRegion = options.strictRegion ?? false;
    this.authMode = options.authMode ?? 'validate-format';
    this.autoCreateBuckets = options.autoCreateBuckets ?? true;
    this.virtualHostSuffixes = options.virtualHostSuffixes ?? ['.localhost', '.127.0.0.1.nip.io'];
    this.maxRequestLog = options.maxRequestLog ?? 1_000;

    for (const bucketName of options.initialBuckets ?? []) {
      this.ensureBucket(bucketName);
    }
  }

  static async start(options: S3MockOptions = {}): Promise<S3MockServer> {
    const host = options.host ?? '127.0.0.1';
    const requestedPort = options.port ?? 0;

    let instance: S3MockServer | undefined;

    const server = http.createServer((req, res) => {
      if (instance === undefined) {
        res.statusCode = 503;
        res.end();
        return;
      }
      void instance.handleRequest(req, res).catch((err: unknown) => {
        if (!res.headersSent) {
          const message = err instanceof Error ? err.message : String(err);
          instance?.sendS3Error(req, res, 500, 'InternalError', message, req.url ?? '/');
        } else {
          res.end();
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(requestedPort, host, () => {
        server.off('error', reject);
        resolve();
      });
    });

    const address = server.address() as AddressInfo;
    instance = new S3MockServer(server, host, address.port, options);
    return instance;
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    await new Promise<void>((resolve, reject) => {
      this.server.close((err) => {
        if (err !== undefined && err !== null) {
          reject(err);
        } else {
          resolve();
        }
      });
      this.server.closeIdleConnections();
      this.server.closeAllConnections();
    });
  }

  private ensureBucket(bucket: string): BucketState {
    let state = this.buckets.get(bucket);
    if (state === undefined) {
      state = {
        objects: new Map<string, S3StoredObject>(),
        lifecycleXml: undefined,
        lifecycleRules: [],
        multipartUploads: new Map<string, MultipartUploadState>(),
      };
      this.buckets.set(bucket, state);
    }
    return state;
  }

  private resolveBucketName(bucket?: string): string | undefined {
    if (bucket !== undefined) {
      return bucket;
    }
    const names = [...this.buckets.keys()];
    return names.length === 1 ? names[0] : undefined;
  }

  getStats(): S3MockStats {
    let totalStoredBytes = 0;
    for (const bucketState of this.buckets.values()) {
      for (const obj of bucketState.objects.values()) {
        totalStoredBytes += obj.size;
      }
    }
    return {
      putCount: this.putCount,
      getCount: this.getCount,
      rangeGetCount: this.rangeGetCount,
      headCount: this.headCount,
      deleteCount: this.deleteCount,
      listCount: this.listCount,
      lifecyclePutCount: this.lifecyclePutCount,
      lifecycleGetCount: this.lifecycleGetCount,
      bucketPutCount: this.bucketPutCount,
      bucketHeadCount: this.bucketHeadCount,
      authFailureCount: this.authFailureCount,
      faultInjectedCount: this.faultInjectedCount,
      bytesUploaded: this.bytesUploaded,
      bytesDownloaded: this.bytesDownloaded,
      totalStoredBytes,
      requestLog: [...this.requestLog],
    };
  }

  resetStats(): void {
    this.putCount = 0;
    this.getCount = 0;
    this.rangeGetCount = 0;
    this.headCount = 0;
    this.deleteCount = 0;
    this.listCount = 0;
    this.lifecyclePutCount = 0;
    this.lifecycleGetCount = 0;
    this.bucketPutCount = 0;
    this.bucketHeadCount = 0;
    this.authFailureCount = 0;
    this.faultInjectedCount = 0;
    this.bytesUploaded = 0;
    this.bytesDownloaded = 0;
    this.requestLog.length = 0;
  }

  resetAll(): void {
    this.buckets.clear();
    this.faults.length = 0;
    this.resetStats();
  }

  objectsByPrefix(prefix: string, bucket?: string): S3StoredObject[] {
    const results: S3StoredObject[] = [];
    if (bucket !== undefined) {
      const state = this.buckets.get(bucket);
      if (state === undefined) {
        return results;
      }
      for (const obj of state.objects.values()) {
        if (obj.key.startsWith(prefix)) {
          results.push(obj);
        }
      }
    } else {
      for (const state of this.buckets.values()) {
        for (const obj of state.objects.values()) {
          if (obj.key.startsWith(prefix)) {
            results.push(obj);
          }
        }
      }
    }
    results.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return results;
  }

  getRawObject(key: string, bucket?: string): Buffer | undefined {
    const meta = this.getObjectMeta(key, bucket);
    return meta?.body;
  }

  getObjectMeta(key: string, bucket?: string): S3StoredObject | undefined {
    if (bucket !== undefined) {
      return this.buckets.get(bucket)?.objects.get(key);
    }
    for (const state of this.buckets.values()) {
      const found = state.objects.get(key);
      if (found !== undefined) {
        return found;
      }
    }
    return undefined;
  }

  listBuckets(): string[] {
    return [...this.buckets.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  getLifecycleXml(bucket?: string): string | undefined {
    const target = this.resolveBucketName(bucket);
    if (target !== undefined) {
      return this.buckets.get(target)?.lifecycleXml;
    }
    for (const state of this.buckets.values()) {
      if (state.lifecycleXml !== undefined) {
        return state.lifecycleXml;
      }
    }
    return undefined;
  }

  getParsedLifecycleRules(bucket?: string): S3LifecycleRule[] {
    const target = this.resolveBucketName(bucket);
    if (target !== undefined) {
      return [...(this.buckets.get(target)?.lifecycleRules ?? [])];
    }
    for (const state of this.buckets.values()) {
      if (state.lifecycleRules.length > 0) {
        return [...state.lifecycleRules];
      }
    }
    return [];
  }

  putObjectDirect(
    bucket: string,
    key: string,
    body: Buffer | Uint8Array,
    contentType = 'application/octet-stream',
  ): void {
    const state = this.ensureBucket(bucket);
    const buf = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    state.objects.set(key, {
      bucket,
      key,
      body: Buffer.from(buf),
      size: buf.length,
      etag: `"${md5Hex(buf)}"`,
      contentType,
      lastModified: new Date(),
      metadata: {},
    });
  }

  injectFault(rule: S3FaultRule): void {
    this.faults.push({ ...rule });
  }

  injectPutErrors(count: number, statusCode = 503, keyPrefix?: string): void {
    this.injectFault({
      operation: 'PUT',
      statusCode,
      keyPrefix,
      remaining: count,
    });
  }

  injectGetErrors(count: number, statusCode = 503, keyPrefix?: string): void {
    this.injectFault({
      operation: 'GET',
      statusCode,
      keyPrefix,
      remaining: count,
    });
  }

  clearFaults(): void {
    this.faults.length = 0;
  }

  private recordLog(entry: S3RequestLogEntry): void {
    this.requestLog.push(entry);
    while (this.requestLog.length > this.maxRequestLog) {
      this.requestLog.shift();
    }
  }

  private parseRoute(req: http.IncomingMessage): ParsedRoute {
    const rawUrl = req.url ?? '/';
    const qIdx = rawUrl.indexOf('?');
    const rawPath = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
    const rawQuery = qIdx === -1 ? '' : rawUrl.slice(qIdx + 1);
    const queryParams = new URLSearchParams(rawQuery);

    const hostHeader = (req.headers.host ?? '').trim();
    const hostname = (
      hostHeader.startsWith('[')
        ? hostHeader.slice(0, hostHeader.indexOf(']') + 1)
        : (hostHeader.split(':')[0] ?? '')
    ).toLowerCase();

    const isIpOrPlainLocalhost =
      hostname === '' ||
      hostname === 'localhost' ||
      /^\d+\.\d+\.\d+\.\d+$/.test(hostname) ||
      /^\[.*\]$/.test(hostname);

    let matchedSuffix: string | undefined;
    if (!isIpOrPlainLocalhost) {
      for (const suffix of this.virtualHostSuffixes) {
        if (hostname.endsWith(suffix.toLowerCase()) && hostname.length > suffix.length) {
          matchedSuffix = suffix.toLowerCase();
          break;
        }
      }
    }

    if (matchedSuffix !== undefined) {
      const subdomain = hostname.slice(0, hostname.length - matchedSuffix.length);
      const s3Style = /^(.+?)\.s3(?:\.[^.]+)?$/.exec(subdomain);
      const bucket = s3Style?.[1] ?? subdomain;
      const rawKey = rawPath.startsWith('/') ? rawPath.slice(1) : rawPath;
      const key = rawKey === '' ? '' : safeDecodeKeyPath(rawKey);
      return { bucket, key, rawPath, rawQuery, queryParams };
    }

    // Path-style routing
    const trimmed = rawPath.startsWith('/') ? rawPath.slice(1) : rawPath;
    if (trimmed === '') {
      return { bucket: '', key: '', rawPath, rawQuery, queryParams };
    }
    const slashIdx = trimmed.indexOf('/');
    if (slashIdx === -1) {
      return {
        bucket: decodeURIComponent(trimmed),
        key: '',
        rawPath,
        rawQuery,
        queryParams,
      };
    }
    const rawBucket = trimmed.slice(0, slashIdx);
    const rawKey = trimmed.slice(slashIdx + 1);
    return {
      bucket: decodeURIComponent(rawBucket),
      key: rawKey === '' ? '' : safeDecodeKeyPath(rawKey),
      rawPath,
      rawQuery,
      queryParams,
    };
  }

  private classifyOperation(method: string, route: ParsedRoute): S3Operation {
    const hasLifecycle = route.queryParams.has('lifecycle');
    const hasUploads = route.queryParams.has('uploads');
    const hasUploadId = route.queryParams.has('uploadId');
    const hasDelete = route.queryParams.has('delete');

    if (hasUploads || hasUploadId) {
      return 'MULTIPART';
    }
    if (route.key === '') {
      if (hasLifecycle) {
        if (method === 'PUT') return 'LIFECYCLE_PUT';
        if (method === 'GET') return 'LIFECYCLE_GET';
        if (method === 'DELETE') return 'DELETE';
      }
      if (method === 'POST' && hasDelete) return 'DELETE';
      if (method === 'PUT') return 'BUCKET_PUT';
      if (method === 'HEAD') return 'BUCKET_HEAD';
      if (method === 'GET') return 'LIST';
      return 'ANY';
    }
    if (method === 'PUT') return 'PUT';
    if (method === 'GET') return 'GET';
    if (method === 'HEAD') return 'HEAD';
    if (method === 'DELETE') return 'DELETE';
    return 'ANY';
  }

  private matchFault(
    operation: S3Operation,
    key: string,
    beforeAuth: boolean,
  ): S3FaultRule | undefined {
    for (let i = 0; i < this.faults.length; i++) {
      const rule = this.faults[i];
      if (rule === undefined || rule.remaining <= 0) {
        continue;
      }
      if ((rule.beforeAuth ?? false) !== beforeAuth) {
        continue;
      }
      if (rule.operation !== 'ANY' && rule.operation !== operation) {
        continue;
      }
      if (rule.keyPrefix !== undefined && !key.startsWith(rule.keyPrefix)) {
        continue;
      }
      rule.remaining -= 1;
      if (rule.remaining <= 0) {
        this.faults.splice(i, 1);
      }
      return rule;
    }
    return undefined;
  }

  private applyStandardHeaders(res: http.ServerResponse): string {
    const requestId = `ratata-s3-${++this.requestSeq}`;
    res.setHeader('x-amz-request-id', requestId);
    res.setHeader('x-amz-id-2', Buffer.from(requestId, 'utf8').toString('base64'));
    res.setHeader('Server', 'RatataS3Mock');
    return requestId;
  }

  private sendS3Error(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    statusCode: number,
    code: string,
    message: string,
    resource: string,
    extraHeaders?: Readonly<Record<string, string>>,
  ): number {
    const requestId = this.applyStandardHeaders(res);
    res.statusCode = statusCode;
    res.setHeader('Content-Type', 'application/xml');
    if (extraHeaders !== undefined) {
      for (const [k, v] of Object.entries(extraHeaders)) {
        res.setHeader(k, v);
      }
    }
    if ((req.method ?? '').toUpperCase() === 'HEAD') {
      res.end();
      return 0;
    }
    const xml =
      `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<Error>\n` +
      `  <Code>${xmlEscape(code)}</Code>\n` +
      `  <Message>${xmlEscape(message)}</Message>\n` +
      `  <Resource>${xmlEscape(resource)}</Resource>\n` +
      `  <RequestId>${requestId}</RequestId>\n` +
      `</Error>\n`;
    const body = Buffer.from(xml, 'utf8');
    res.setHeader('Content-Length', String(body.length));
    res.end(body);
    return body.length;
  }

  private verifyAuth(
    req: http.IncomingMessage,
    route: ParsedRoute,
    rawWireBody: Buffer,
  ): { readonly ok: true } | { readonly ok: false; readonly status: number; readonly code: string; readonly message: string } {
    if (this.authMode === 'none') {
      return { ok: true };
    }

    const authHeader = req.headers.authorization;
    let isPresigned = false;
    let credential = '';
    let signedHeaders = '';
    let signature = '';
    let amzDate: string;

    if (typeof authHeader === 'string' && authHeader.startsWith('AWS4-HMAC-SHA256 ')) {
      const rest = authHeader.slice('AWS4-HMAC-SHA256 '.length);
      for (const part of rest.split(',')) {
        const trimmed = part.trim();
        const eq = trimmed.indexOf('=');
        if (eq === -1) continue;
        const k = trimmed.slice(0, eq).trim();
        const v = trimmed.slice(eq + 1).trim();
        if (k === 'Credential') credential = v;
        else if (k === 'SignedHeaders') signedHeaders = v;
        else if (k === 'Signature') signature = v;
      }
      amzDate = normalizeHeaderValue(req.headers['x-amz-date']);
    } else if (route.queryParams.get('X-Amz-Algorithm') === 'AWS4-HMAC-SHA256') {
      isPresigned = true;
      credential = route.queryParams.get('X-Amz-Credential') ?? '';
      signedHeaders = route.queryParams.get('X-Amz-SignedHeaders') ?? '';
      signature = route.queryParams.get('X-Amz-Signature') ?? '';
      amzDate = route.queryParams.get('X-Amz-Date') ?? '';
    } else {
      return {
        ok: false,
        status: 403,
        code: 'AccessDenied',
        message: 'Missing or unsupported AWS SigV4 Authorization header',
      };
    }

    const credParts = credential.split('/');
    if (credParts.length !== 5) {
      return {
        ok: false,
        status: 403,
        code: 'AccessDenied',
        message: 'Malformed SigV4 Credential scope',
      };
    }
    const [accessKey, dateStamp, scopeRegion, service, terminator] = credParts as [
      string,
      string,
      string,
      string,
      string,
    ];

    if (
      !/^\d{8}$/.test(dateStamp) ||
      scopeRegion.length === 0 ||
      (this.strictRegion && scopeRegion !== this.region) ||
      service !== 's3' ||
      terminator !== 'aws4_request' ||
      signedHeaders.length === 0 ||
      !signedHeaders.split(';').includes('host') ||
      !/^[0-9a-f]{64}$/i.test(signature)
    ) {
      return {
        ok: false,
        status: 403,
        code: 'AccessDenied',
        message: 'Invalid SigV4 credential scope, signed headers, or signature format',
      };
    }

    if (!constantTimeEquals(accessKey, this.accessKeyId)) {
      return {
        ok: false,
        status: 403,
        code: 'InvalidAccessKeyId',
        message: 'The AWS Access Key Id you provided does not exist in our records.',
      };
    }

    if (amzDate !== '') {
      if (!/^\d{8}T\d{6}Z$/.test(amzDate) || amzDate.slice(0, 8) !== dateStamp) {
        return {
          ok: false,
          status: 403,
          code: 'AccessDenied',
          message: 'x-amz-date mismatch with Credential date stamp',
        };
      }
    } else if (this.authMode === 'verify-signature') {
      return {
        ok: false,
        status: 403,
        code: 'AccessDenied',
        message: 'Missing x-amz-date header required for SigV4 signature verification',
      };
    }

    const contentShaHeader = normalizeHeaderValue(req.headers['x-amz-content-sha256']);
    if (
      contentShaHeader !== '' &&
      contentShaHeader !== 'UNSIGNED-PAYLOAD' &&
      !STREAMING_CONTENT_SHA256.has(contentShaHeader)
    ) {
      const actualHash = sha256Hex(rawWireBody);
      if (!/^[0-9a-f]{64}$/i.test(contentShaHeader) || contentShaHeader.toLowerCase() !== actualHash) {
        return {
          ok: false,
          status: 400,
          code: 'XAmzContentSHA256Mismatch',
          message: 'The provided x-amz-content-sha256 header does not match computed body hash.',
        };
      }
    }

    if (this.authMode === 'verify-signature') {
      const method = (req.method ?? 'GET').toUpperCase();
      const canonicalUri = buildCanonicalUri(route.rawPath);
      const canonicalQuery = buildCanonicalQuery(route.rawQuery, isPresigned);
      const headerNames = signedHeaders.split(';');
      const canonicalHeaders = headerNames
        .map((h) => `${h}:${normalizeHeaderValue(req.headers[h])}\n`)
        .join('');

      const hashedPayload = isPresigned
        ? 'UNSIGNED-PAYLOAD'
        : contentShaHeader !== ''
          ? contentShaHeader
          : sha256Hex(rawWireBody);

      const canonicalRequest = [
        method,
        canonicalUri,
        canonicalQuery,
        canonicalHeaders,
        signedHeaders,
        hashedPayload,
      ].join('\n');

      const scope = `${dateStamp}/${scopeRegion}/${service}/aws4_request`;
      const stringToSign = [
        'AWS4-HMAC-SHA256',
        amzDate,
        scope,
        sha256Hex(canonicalRequest),
      ].join('\n');

      const kDate = hmacSha256(`AWS4${this.secretAccessKey}`, dateStamp);
      const kRegion = hmacSha256(kDate, scopeRegion);
      const kService = hmacSha256(kRegion, service);
      const kSigning = hmacSha256(kService, 'aws4_request');
      const expectedSig = hmacSha256Hex(kSigning, stringToSign);

      if (!constantTimeEquals(expectedSig, signature.toLowerCase())) {
        return {
          ok: false,
          status: 403,
          code: 'SignatureDoesNotMatch',
          message: 'The request signature we calculated does not match the signature you provided.',
        };
      }
    }

    return { ok: true };
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const rawWireBody = await readRequestBody(req);

    let route: ParsedRoute;
    try {
      route = this.parseRoute(req);
    } catch {
      this.sendS3Error(req, res, 400, 'InvalidURI', 'Malformed percent-encoding in URI', req.url ?? '/');
      return;
    }

    const operation = this.classifyOperation(method, route);
    const rangeHeader =
      typeof req.headers.range === 'string' ? req.headers.range : undefined;

    // 1. Optional pre-auth fault injection
    const preAuthFault = this.matchFault(operation, route.key, true);
    if (preAuthFault !== undefined) {
      if (preAuthFault.delayMs !== undefined && preAuthFault.delayMs > 0) {
        await sleep(preAuthFault.delayMs);
      }
      this.faultInjectedCount += 1;
      const extraHeaders =
        preAuthFault.retryAfterSeconds !== undefined
          ? { 'Retry-After': String(preAuthFault.retryAfterSeconds) }
          : undefined;
      const respBytes = this.sendS3Error(
        req,
        res,
        preAuthFault.statusCode,
        preAuthFault.errorCode ?? defaultErrorCodeForStatus(preAuthFault.statusCode),
        preAuthFault.errorMessage ?? 'Injected S3 fault',
        route.rawPath,
        extraHeaders,
      );
      this.recordLog({
        timestampMs: Date.now(),
        method,
        operation,
        bucket: route.bucket,
        key: route.key,
        statusCode: preAuthFault.statusCode,
        rangeHeader,
        requestBytes: rawWireBody.length,
        responseBytes: respBytes,
      });
      return;
    }

    // 2. SigV4 authentication & content-sha256 verification
    const authResult = this.verifyAuth(req, route, rawWireBody);
    if (!authResult.ok) {
      if (authResult.status === 403) {
        this.authFailureCount += 1;
      }
      const respBytes = this.sendS3Error(
        req,
        res,
        authResult.status,
        authResult.code,
        authResult.message,
        route.rawPath,
      );
      this.recordLog({
        timestampMs: Date.now(),
        method,
        operation,
        bucket: route.bucket,
        key: route.key,
        statusCode: authResult.status,
        rangeHeader,
        requestBytes: rawWireBody.length,
        responseBytes: respBytes,
      });
      return;
    }

    // 3. Post-auth fault injection
    const postAuthFault = this.matchFault(operation, route.key, false);
    if (postAuthFault !== undefined) {
      if (postAuthFault.delayMs !== undefined && postAuthFault.delayMs > 0) {
        await sleep(postAuthFault.delayMs);
      }
      this.faultInjectedCount += 1;
      const extraHeaders =
        postAuthFault.retryAfterSeconds !== undefined
          ? { 'Retry-After': String(postAuthFault.retryAfterSeconds) }
          : undefined;
      const respBytes = this.sendS3Error(
        req,
        res,
        postAuthFault.statusCode,
        postAuthFault.errorCode ?? defaultErrorCodeForStatus(postAuthFault.statusCode),
        postAuthFault.errorMessage ?? 'Injected S3 fault',
        route.rawPath,
        extraHeaders,
      );
      this.recordLog({
        timestampMs: Date.now(),
        method,
        operation,
        bucket: route.bucket,
        key: route.key,
        statusCode: postAuthFault.statusCode,
        rangeHeader,
        requestBytes: rawWireBody.length,
        responseBytes: respBytes,
      });
      return;
    }

    // 4. Decode aws-chunked body if streaming payload used
    const contentShaHeader = normalizeHeaderValue(req.headers['x-amz-content-sha256']);
    const contentEncodingHeader = normalizeHeaderValue(req.headers['content-encoding']);
    let decodedBody = rawWireBody;
    if (
      STREAMING_CONTENT_SHA256.has(contentShaHeader) ||
      contentEncodingHeader.toLowerCase().includes('aws-chunked')
    ) {
      try {
        decodedBody = decodeAwsChunkedBody(rawWireBody);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Invalid aws-chunked stream';
        const respBytes = this.sendS3Error(req, res, 400, 'InvalidArgument', msg, route.rawPath);
        this.recordLog({
          timestampMs: Date.now(),
          method,
          operation,
          bucket: route.bucket,
          key: route.key,
          statusCode: 400,
          rangeHeader,
          requestBytes: rawWireBody.length,
          responseBytes: respBytes,
        });
        return;
      }
    }

    // 5. Dispatch S3 operations
    const { statusCode, responseBytes } = this.dispatchOperation(
      req,
      res,
      method,
      route,
      decodedBody,
    );

    this.recordLog({
      timestampMs: Date.now(),
      method,
      operation,
      bucket: route.bucket,
      key: route.key,
      statusCode,
      rangeHeader,
      requestBytes: decodedBody.length,
      responseBytes,
    });
  }

  private extractMetadata(req: http.IncomingMessage): Record<string, string> {
    const metadata: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lower = k.toLowerCase();
      if (lower.startsWith('x-amz-meta-')) {
        metadata[lower.slice('x-amz-meta-'.length)] = normalizeHeaderValue(v);
      }
    }
    return metadata;
  }

  private dispatchOperation(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    method: string,
    route: ParsedRoute,
    body: Buffer,
  ): { readonly statusCode: number; readonly responseBytes: number } {
    // Service-level ListBuckets / root-path validation
    if (route.bucket === '') {
      if (route.key === '' && method === 'GET') {
        this.applyStandardHeaders(res);
        const bucketsXml = this.listBuckets()
          .map(
            (name) =>
              `<Bucket><Name>${xmlEscape(name)}</Name><CreationDate>${new Date().toISOString()}</CreationDate></Bucket>`,
          )
          .join('');
        const xml =
          `<?xml version="1.0" encoding="UTF-8"?>\n` +
          `<ListAllMyBucketsResult xmlns="${S3_XMLNS}"><Buckets>${bucketsXml}</Buckets></ListAllMyBucketsResult>`;
        const buf = Buffer.from(xml, 'utf8');
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/xml');
        res.setHeader('Content-Length', String(buf.length));
        res.end(buf);
        return { statusCode: 200, responseBytes: buf.length };
      }
      return {
        statusCode: 400,
        responseBytes: this.sendS3Error(
          req,
          res,
          400,
          'InvalidBucketName',
          `Bucket name is required for S3 ${method} operation`,
          route.rawPath,
        ),
      };
    }

    // Multipart upload operations
    if (route.key !== '' && route.queryParams.has('uploads') && method === 'POST') {
      return this.handleMultipartInitiate(req, res, route);
    }
    if (route.key !== '' && route.queryParams.has('uploadId')) {
      const uploadId = route.queryParams.get('uploadId') ?? '';
      if (method === 'PUT' && route.queryParams.has('partNumber')) {
        return this.handleMultipartUploadPart(req, res, route, uploadId, body);
      }
      if (method === 'POST') {
        return this.handleMultipartComplete(req, res, route, uploadId);
      }
      if (method === 'DELETE') {
        return this.handleMultipartAbort(res, route, uploadId);
      }
    }

    // Bucket-level operations
    if (route.key === '') {
      if (route.queryParams.has('lifecycle')) {
        if (method === 'PUT') return this.handleLifecyclePut(req, res, route, body);
        if (method === 'GET') return this.handleLifecycleGet(req, res, route);
        if (method === 'DELETE') return this.handleLifecycleDelete(req, res, route);
      }
      if (method === 'POST' && route.queryParams.has('delete')) {
        return this.handleBatchDelete(req, res, route, body);
      }
      if (method === 'PUT') {
        this.ensureBucket(route.bucket);
        this.bucketPutCount += 1;
        this.applyStandardHeaders(res);
        res.statusCode = 200;
        res.setHeader('Content-Length', '0');
        res.end();
        return { statusCode: 200, responseBytes: 0 };
      }
      if (method === 'HEAD') {
        this.bucketHeadCount += 1;
        if (!this.buckets.has(route.bucket)) {
          if (this.autoCreateBuckets) {
            this.ensureBucket(route.bucket);
          } else {
            return {
              statusCode: 404,
              responseBytes: this.sendS3Error(
                req,
                res,
                404,
                'NoSuchBucket',
                `Bucket ${route.bucket} does not exist`,
                route.rawPath,
              ),
            };
          }
        }
        this.applyStandardHeaders(res);
        res.statusCode = 200;
        res.end();
        return { statusCode: 200, responseBytes: 0 };
      }
      if (method === 'GET') {
        return this.handleListObjects(req, res, route);
      }
      if (method === 'DELETE') {
        const bucketState = this.buckets.get(route.bucket);
        if (bucketState === undefined) {
          return {
            statusCode: 404,
            responseBytes: this.sendS3Error(
              req,
              res,
              404,
              'NoSuchBucket',
              `Bucket ${route.bucket} does not exist`,
              route.rawPath,
            ),
          };
        }
        if (bucketState.objects.size > 0) {
          return {
            statusCode: 409,
            responseBytes: this.sendS3Error(
              req,
              res,
              409,
              'BucketNotEmpty',
              `The bucket ${route.bucket} you tried to delete is not empty`,
              route.rawPath,
            ),
          };
        }
        this.buckets.delete(route.bucket);
        this.applyStandardHeaders(res);
        res.statusCode = 204;
        res.end();
        return { statusCode: 204, responseBytes: 0 };
      }
      return {
        statusCode: 405,
        responseBytes: this.sendS3Error(
          req,
          res,
          405,
          'MethodNotAllowed',
          `Unsupported S3 bucket method ${method}`,
          route.rawPath,
        ),
      };
    }

    // Object-level operations
    if (method === 'PUT') {
      return this.handlePutObject(req, res, route, body);
    }
    if (method === 'GET' || method === 'HEAD') {
      return this.handleGetOrHeadObject(req, res, method, route);
    }
    if (method === 'DELETE') {
      return this.handleDeleteObject(res, route);
    }

    return {
      statusCode: 405,
      responseBytes: this.sendS3Error(
        req,
        res,
        405,
        'MethodNotAllowed',
        `Unsupported S3 method ${method}`,
        route.rawPath,
      ),
    };
  }

  private handleLifecyclePut(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    route: ParsedRoute,
    body: Buffer,
  ): { readonly statusCode: number; readonly responseBytes: number } {
    let bucketState = this.buckets.get(route.bucket);
    if (bucketState === undefined) {
      if (this.autoCreateBuckets) {
        bucketState = this.ensureBucket(route.bucket);
      } else {
        return {
          statusCode: 404,
          responseBytes: this.sendS3Error(
            req,
            res,
            404,
            'NoSuchBucket',
            `Bucket ${route.bucket} does not exist`,
            route.rawPath,
          ),
        };
      }
    }
    const xml = body.toString('utf8');
    if (!/<LifecycleConfiguration\b/i.test(xml)) {
      return {
        statusCode: 400,
        responseBytes: this.sendS3Error(
          req,
          res,
          400,
          'MalformedXML',
          'Lifecycle configuration XML must contain <LifecycleConfiguration>',
          route.rawPath,
        ),
      };
    }
    bucketState.lifecycleXml = xml;
    bucketState.lifecycleRules = parseLifecycleRules(xml);
    this.lifecyclePutCount += 1;
    this.applyStandardHeaders(res);
    res.statusCode = 200;
    res.setHeader('Content-Length', '0');
    res.end();
    return { statusCode: 200, responseBytes: 0 };
  }

  private handleLifecycleGet(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    route: ParsedRoute,
  ): { readonly statusCode: number; readonly responseBytes: number } {
    this.lifecycleGetCount += 1;
    const bucketState = this.buckets.get(route.bucket);
    if (bucketState === undefined || bucketState.lifecycleXml === undefined) {
      return {
        statusCode: 404,
        responseBytes: this.sendS3Error(
          req,
          res,
          404,
          'NoSuchLifecycleConfiguration',
          'The lifecycle configuration does not exist',
          route.rawPath,
        ),
      };
    }
    const buf = Buffer.from(bucketState.lifecycleXml, 'utf8');
    this.applyStandardHeaders(res);
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/xml');
    res.setHeader('Content-Length', String(buf.length));
    res.end(buf);
    return { statusCode: 200, responseBytes: buf.length };
  }

  private handleLifecycleDelete(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    route: ParsedRoute,
  ): { readonly statusCode: number; readonly responseBytes: number } {
    const bucketState = this.buckets.get(route.bucket);
    if (bucketState === undefined && !this.autoCreateBuckets) {
      return {
        statusCode: 404,
        responseBytes: this.sendS3Error(
          req,
          res,
          404,
          'NoSuchBucket',
          `Bucket ${route.bucket} does not exist`,
          route.rawPath,
        ),
      };
    }
    if (bucketState !== undefined) {
      bucketState.lifecycleXml = undefined;
      bucketState.lifecycleRules = [];
    }
    this.applyStandardHeaders(res);
    res.statusCode = 204;
    res.end();
    return { statusCode: 204, responseBytes: 0 };
  }

  private handlePutObject(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    route: ParsedRoute,
    body: Buffer,
  ): { readonly statusCode: number; readonly responseBytes: number } {
    let bucketState = this.buckets.get(route.bucket);
    if (bucketState === undefined) {
      if (this.autoCreateBuckets) {
        bucketState = this.ensureBucket(route.bucket);
      } else {
        return {
          statusCode: 404,
          responseBytes: this.sendS3Error(
            req,
            res,
            404,
            'NoSuchBucket',
            `Bucket ${route.bucket} does not exist`,
            route.rawPath,
          ),
        };
      }
    }

    const storedCopy = Buffer.from(body);
    const etag = `"${md5Hex(storedCopy)}"`;
    const contentType =
      normalizeHeaderValue(req.headers['content-type']) || 'application/octet-stream';
    const rawEnc = normalizeHeaderValue(req.headers['content-encoding']);
    const cleanedEnc = rawEnc
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s !== '' && s.toLowerCase() !== 'aws-chunked')
      .join(', ');

    bucketState.objects.set(route.key, {
      bucket: route.bucket,
      key: route.key,
      body: storedCopy,
      size: storedCopy.length,
      etag,
      contentType,
      contentEncoding: cleanedEnc !== '' ? cleanedEnc : undefined,
      lastModified: new Date(),
      metadata: this.extractMetadata(req),
    });

    this.putCount += 1;
    this.bytesUploaded += storedCopy.length;

    this.applyStandardHeaders(res);
    res.statusCode = 200;
    res.setHeader('ETag', etag);
    res.setHeader('Content-Length', '0');
    res.end();
    return { statusCode: 200, responseBytes: 0 };
  }

  private handleGetOrHeadObject(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    method: 'GET' | 'HEAD',
    route: ParsedRoute,
  ): { readonly statusCode: number; readonly responseBytes: number } {
    const bucketState = this.buckets.get(route.bucket);
    if (bucketState === undefined) {
      return {
        statusCode: 404,
        responseBytes: this.sendS3Error(
          req,
          res,
          404,
          'NoSuchBucket',
          `The specified bucket ${route.bucket} does not exist`,
          route.rawPath,
        ),
      };
    }

    const obj = bucketState.objects.get(route.key);
    if (obj === undefined) {
      return {
        statusCode: 404,
        responseBytes: this.sendS3Error(
          req,
          res,
          404,
          'NoSuchKey',
          `The specified key ${route.key} does not exist`,
          route.rawPath,
        ),
      };
    }

    // Validate Range BEFORE setting object response headers (ETag, Content-Encoding, x-amz-meta-*)
    // so 416 InvalidRange never leaks stale Content-Encoding or object metadata onto XML error bodies.
    const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined;
    const hasRange = rangeHeader !== undefined && rangeHeader.trim() !== '';
    let parsedRange: { readonly start: number; readonly end: number } | undefined;

    if (hasRange) {
      const check = parseHttpRangeHeader(rangeHeader, obj.size);
      if (!check.ok) {
        return {
          statusCode: 416,
          responseBytes: this.sendS3Error(
            req,
            res,
            416,
            'InvalidRange',
            `The requested range "${rangeHeader}" is not satisfiable`,
            route.rawPath,
            { 'Content-Range': `bytes */${obj.size}` },
          ),
        };
      }
      parsedRange = { start: check.start, end: check.end };
    }

    this.applyStandardHeaders(res);
    res.setHeader('ETag', obj.etag);
    res.setHeader('Last-Modified', obj.lastModified.toUTCString());
    res.setHeader('Content-Type', obj.contentType);
    res.setHeader('Accept-Ranges', 'bytes');
    if (obj.contentEncoding !== undefined) {
      res.setHeader('Content-Encoding', obj.contentEncoding);
    }
    for (const [metaKey, metaVal] of Object.entries(obj.metadata)) {
      res.setHeader(`x-amz-meta-${metaKey}`, metaVal);
    }

    if (parsedRange === undefined) {
      res.statusCode = 200;
      res.setHeader('Content-Length', String(obj.size));
      if (method === 'HEAD') {
        this.headCount += 1;
        res.end();
        return { statusCode: 200, responseBytes: 0 };
      }
      this.getCount += 1;
      this.bytesDownloaded += obj.size;
      res.end(obj.body);
      return { statusCode: 200, responseBytes: obj.size };
    }

    const slice = obj.body.subarray(parsedRange.start, parsedRange.end + 1);
    res.statusCode = 206;
    res.setHeader('Content-Range', `bytes ${parsedRange.start}-${parsedRange.end}/${obj.size}`);
    res.setHeader('Content-Length', String(slice.length));
    if (method === 'HEAD') {
      this.headCount += 1;
      res.end();
      return { statusCode: 206, responseBytes: 0 };
    }
    this.getCount += 1;
    this.rangeGetCount += 1;
    this.bytesDownloaded += slice.length;
    res.end(slice);
    return { statusCode: 206, responseBytes: slice.length };
  }

  private handleDeleteObject(
    res: http.ServerResponse,
    route: ParsedRoute,
  ): { readonly statusCode: number; readonly responseBytes: number } {
    this.buckets.get(route.bucket)?.objects.delete(route.key);
    this.deleteCount += 1;
    this.applyStandardHeaders(res);
    res.statusCode = 204;
    res.end();
    return { statusCode: 204, responseBytes: 0 };
  }

  private handleBatchDelete(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    route: ParsedRoute,
    body: Buffer,
  ): { readonly statusCode: number; readonly responseBytes: number } {
    const bucketState = this.buckets.get(route.bucket);
    if (bucketState === undefined && !this.autoCreateBuckets) {
      return {
        statusCode: 404,
        responseBytes: this.sendS3Error(
          req,
          res,
          404,
          'NoSuchBucket',
          `Bucket ${route.bucket} does not exist`,
          route.rawPath,
        ),
      };
    }
    const xmlText = body.toString('utf8');
    const keyRe = /<Key>([\s\S]*?)<\/Key>/gi;
    const deletedKeys: string[] = [];
    let match: RegExpExecArray | null;
    while ((match = keyRe.exec(xmlText)) !== null) {
      const k = xmlUnescape(match[1] ?? '');
      bucketState?.objects.delete(k);
      deletedKeys.push(k);
    }
    this.deleteCount += deletedKeys.length;
    const deletedXml = deletedKeys
      .map((k) => `<Deleted><Key>${xmlEscape(k)}</Key></Deleted>`)
      .join('');
    const respXml =
      `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<DeleteResult xmlns="${S3_XMLNS}">${deletedXml}</DeleteResult>`;
    const buf = Buffer.from(respXml, 'utf8');
    this.applyStandardHeaders(res);
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/xml');
    res.setHeader('Content-Length', String(buf.length));
    res.end(buf);
    return { statusCode: 200, responseBytes: buf.length };
  }

  private handleListObjects(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    route: ParsedRoute,
  ): { readonly statusCode: number; readonly responseBytes: number } {
    let bucketState = this.buckets.get(route.bucket);
    if (bucketState === undefined) {
      if (this.autoCreateBuckets) {
        bucketState = this.ensureBucket(route.bucket);
      } else {
        return {
          statusCode: 404,
          responseBytes: this.sendS3Error(
            req,
            res,
            404,
            'NoSuchBucket',
            `Bucket ${route.bucket} does not exist`,
            route.rawPath,
          ),
        };
      }
    }

    this.listCount += 1;
    const isV2 = route.queryParams.get('list-type') === '2';
    const prefix = route.queryParams.get('prefix') ?? '';
    const delimiter = route.queryParams.get('delimiter') ?? '';
    const rawMaxKeys = Number.parseInt(route.queryParams.get('max-keys') ?? '1000', 10);
    const maxKeys = Number.isNaN(rawMaxKeys) || rawMaxKeys < 0 ? 1000 : rawMaxKeys;

    const continuationToken = route.queryParams.get('continuation-token') ?? '';
    const startAfter = route.queryParams.get('start-after') ?? '';
    const marker = route.queryParams.get('marker') ?? '';

    const cursor = isV2
      ? continuationToken !== ''
        ? Buffer.from(continuationToken, 'base64').toString('utf8')
        : startAfter
      : marker;

    const sortedKeys = [...bucketState.objects.keys()]
      .filter((k) => k.startsWith(prefix))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    type ListItem =
      | { readonly kind: 'obj'; readonly sortKey: string; readonly obj: S3StoredObject }
      | { readonly kind: 'prefix'; readonly sortKey: string; readonly prefix: string };

    const allItems: ListItem[] = [];
    const seenPrefixes = new Set<string>();

    for (const key of sortedKeys) {
      if (delimiter !== '') {
        const delimIdx = key.indexOf(delimiter, prefix.length);
        if (delimIdx !== -1) {
          const commonPrefix = key.slice(0, delimIdx + delimiter.length);
          if (!seenPrefixes.has(commonPrefix)) {
            seenPrefixes.add(commonPrefix);
            allItems.push({ kind: 'prefix', sortKey: commonPrefix, prefix: commonPrefix });
          }
          continue;
        }
      }
      const obj = bucketState.objects.get(key);
      if (obj !== undefined) {
        allItems.push({ kind: 'obj', sortKey: key, obj });
      }
    }

    allItems.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0));
    const items = cursor === '' ? allItems : allItems.filter((item) => item.sortKey > cursor);

    const isTruncated = maxKeys > 0 && items.length > maxKeys;
    const pageItems = items.slice(0, maxKeys);
    const lastSortKey =
      pageItems.length > 0 ? (pageItems[pageItems.length - 1]?.sortKey ?? '') : '';

    const contentsXml = pageItems
      .filter((item): item is Extract<ListItem, { kind: 'obj' }> => item.kind === 'obj')
      .map(
        ({ obj }) =>
          `<Contents>` +
          `<Key>${xmlEscape(obj.key)}</Key>` +
          `<LastModified>${obj.lastModified.toISOString()}</LastModified>` +
          `<ETag>${xmlEscape(obj.etag)}</ETag>` +
          `<Size>${obj.size}</Size>` +
          `<StorageClass>STANDARD</StorageClass>` +
          `</Contents>`,
      )
      .join('');

    const commonPrefixesXml = pageItems
      .filter((item): item is Extract<ListItem, { kind: 'prefix' }> => item.kind === 'prefix')
      .map((item) => `<CommonPrefixes><Prefix>${xmlEscape(item.prefix)}</Prefix></CommonPrefixes>`)
      .join('');

    const paginationXml = isV2
      ? `<KeyCount>${pageItems.length}</KeyCount>` +
        (continuationToken !== ''
          ? `<ContinuationToken>${xmlEscape(continuationToken)}</ContinuationToken>`
          : '') +
        (isTruncated
          ? `<NextContinuationToken>${xmlEscape(Buffer.from(lastSortKey, 'utf8').toString('base64'))}</NextContinuationToken>`
          : '')
      : `<Marker>${xmlEscape(marker)}</Marker>` +
        (isTruncated ? `<NextMarker>${xmlEscape(lastSortKey)}</NextMarker>` : '');

    const xml =
      `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<ListBucketResult xmlns="${S3_XMLNS}">` +
      `<Name>${xmlEscape(route.bucket)}</Name>` +
      `<Prefix>${xmlEscape(prefix)}</Prefix>` +
      (delimiter !== '' ? `<Delimiter>${xmlEscape(delimiter)}</Delimiter>` : '') +
      `<MaxKeys>${maxKeys}</MaxKeys>` +
      `<IsTruncated>${isTruncated ? 'true' : 'false'}</IsTruncated>` +
      paginationXml +
      contentsXml +
      commonPrefixesXml +
      `</ListBucketResult>`;

    const buf = Buffer.from(xml, 'utf8');
    this.applyStandardHeaders(res);
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/xml');
    res.setHeader('Content-Length', String(buf.length));
    res.end(buf);
    return { statusCode: 200, responseBytes: buf.length };
  }

  private handleMultipartInitiate(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    route: ParsedRoute,
  ): { readonly statusCode: number; readonly responseBytes: number } {
    const bucketState = this.autoCreateBuckets
      ? this.ensureBucket(route.bucket)
      : this.buckets.get(route.bucket);
    if (bucketState === undefined) {
      return {
        statusCode: 404,
        responseBytes: this.sendS3Error(
          req,
          res,
          404,
          'NoSuchBucket',
          `Bucket ${route.bucket} does not exist`,
          route.rawPath,
        ),
      };
    }

    const uploadId = `mpu-${randomBytes(8).toString('hex')}`;
    const contentType =
      normalizeHeaderValue(req.headers['content-type']) || 'application/octet-stream';
    const contentEncoding = normalizeHeaderValue(req.headers['content-encoding']) || undefined;
    bucketState.multipartUploads.set(uploadId, {
      uploadId,
      bucket: route.bucket,
      key: route.key,
      contentType,
      contentEncoding,
      metadata: this.extractMetadata(req),
      parts: new Map<number, Buffer>(),
    });

    const xml =
      `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<InitiateMultipartUploadResult xmlns="${S3_XMLNS}">` +
      `<Bucket>${xmlEscape(route.bucket)}</Bucket>` +
      `<Key>${xmlEscape(route.key)}</Key>` +
      `<UploadId>${xmlEscape(uploadId)}</UploadId>` +
      `</InitiateMultipartUploadResult>`;
    const buf = Buffer.from(xml, 'utf8');
    this.applyStandardHeaders(res);
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/xml');
    res.setHeader('Content-Length', String(buf.length));
    res.end(buf);
    return { statusCode: 200, responseBytes: buf.length };
  }

  private handleMultipartUploadPart(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    route: ParsedRoute,
    uploadId: string,
    body: Buffer,
  ): { readonly statusCode: number; readonly responseBytes: number } {
    const bucketState = this.buckets.get(route.bucket);
    const mpu = bucketState?.multipartUploads.get(uploadId);
    if (mpu === undefined) {
      return {
        statusCode: 404,
        responseBytes: this.sendS3Error(
          req,
          res,
          404,
          'NoSuchUpload',
          `Multipart upload ${uploadId} not found`,
          route.rawPath,
        ),
      };
    }

    const partNumber = Number.parseInt(route.queryParams.get('partNumber') ?? '', 10);
    if (!Number.isSafeInteger(partNumber) || partNumber < 1) {
      return {
        statusCode: 400,
        responseBytes: this.sendS3Error(
          req,
          res,
          400,
          'InvalidArgument',
          'Invalid partNumber',
          route.rawPath,
        ),
      };
    }

    const partCopy = Buffer.from(body);
    mpu.parts.set(partNumber, partCopy);
    this.bytesUploaded += partCopy.length;
    const etag = `"${md5Hex(partCopy)}"`;
    this.applyStandardHeaders(res);
    res.statusCode = 200;
    res.setHeader('ETag', etag);
    res.setHeader('Content-Length', '0');
    res.end();
    return { statusCode: 200, responseBytes: 0 };
  }

  private handleMultipartComplete(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    route: ParsedRoute,
    uploadId: string,
  ): { readonly statusCode: number; readonly responseBytes: number } {
    const bucketState = this.buckets.get(route.bucket);
    const mpu = bucketState?.multipartUploads.get(uploadId);
    if (bucketState === undefined || mpu === undefined) {
      return {
        statusCode: 404,
        responseBytes: this.sendS3Error(
          req,
          res,
          404,
          'NoSuchUpload',
          `Multipart upload ${uploadId} not found`,
          route.rawPath,
        ),
      };
    }

    const sortedPartNums = [...mpu.parts.keys()].sort((a, b) => a - b);
    const orderedParts = sortedPartNums.map((n) => mpu.parts.get(n) ?? Buffer.alloc(0));
    const combined = Buffer.concat(orderedParts);
    const etag = `"${md5Hex(combined)}"`;

    bucketState.objects.set(route.key, {
      bucket: route.bucket,
      key: route.key,
      body: combined,
      size: combined.length,
      etag,
      contentType: mpu.contentType,
      contentEncoding: mpu.contentEncoding,
      lastModified: new Date(),
      metadata: mpu.metadata,
    });
    bucketState.multipartUploads.delete(uploadId);
    this.putCount += 1;

    const xml =
      `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<CompleteMultipartUploadResult xmlns="${S3_XMLNS}">` +
      `<Location>${xmlEscape(`${this.endpoint}/${route.bucket}/${route.key}`)}</Location>` +
      `<Bucket>${xmlEscape(route.bucket)}</Bucket>` +
      `<Key>${xmlEscape(route.key)}</Key>` +
      `<ETag>${xmlEscape(etag)}</ETag>` +
      `</CompleteMultipartUploadResult>`;
    const buf = Buffer.from(xml, 'utf8');
    this.applyStandardHeaders(res);
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/xml');
    res.setHeader('Content-Length', String(buf.length));
    res.end(buf);
    return { statusCode: 200, responseBytes: buf.length };
  }

  private handleMultipartAbort(
    res: http.ServerResponse,
    route: ParsedRoute,
    uploadId: string,
  ): { readonly statusCode: number; readonly responseBytes: number } {
    this.buckets.get(route.bucket)?.multipartUploads.delete(uploadId);
    this.applyStandardHeaders(res);
    res.statusCode = 204;
    res.end();
    return { statusCode: 204, responseBytes: 0 };
  }
}

export function startS3Mock(options?: S3MockOptions): Promise<S3MockServer> {
  return S3MockServer.start(options);
}
