import { createHash } from 'node:crypto';
import * as http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type S3MockServer,
  parseHttpRangeHeader,
  signS3Request,
  startS3Mock,
} from '../harness/s3-mock.js';

function md5Hex(buf: Uint8Array): string {
  return createHash('md5').update(buf).digest('hex');
}

function rawHttpRequest(opts: {
  readonly port: number;
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body?: Buffer;
}): Promise<{ readonly status: number; readonly headers: http.IncomingHttpHeaders; readonly body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: opts.port,
        method: opts.method,
        path: opts.path,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.once('error', reject);
    if (opts.body !== undefined) {
      req.write(opts.body);
    }
    req.end();
  });
}

describe('Built-in S3/Tigris Mock Server (s3-mock.ts)', () => {
  const servers: S3MockServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop();
      if (s !== undefined) {
        await s.close();
      }
    }
  });

  async function launch(opts?: Parameters<typeof startS3Mock>[0]): Promise<S3MockServer> {
    const s = await startS3Mock(opts);
    servers.push(s);
    return s;
  }

  it('handles path-style bucket & binary object CRUD with MD5 ETag, metadata, and idempotent DELETE', async () => {
    const s3 = await launch({ authMode: 'verify-signature' });
    const bucketUrl = `${s3.endpoint}/replays-bucket`;

    const putBucketRes = await fetch(bucketUrl, {
      method: 'PUT',
      headers: signS3Request({
        method: 'PUT',
        url: bucketUrl,
        accessKeyId: s3.accessKeyId,
        secretAccessKey: s3.secretAccessKey,
      }),
    });
    expect(putBucketRes.status).toBe(200);

    const headBucketRes = await fetch(bucketUrl, {
      method: 'HEAD',
      headers: signS3Request({
        method: 'HEAD',
        url: bucketUrl,
        accessKeyId: s3.accessKeyId,
        secretAccessKey: s3.secretAccessKey,
      }),
    });
    expect(headBucketRes.status).toBe(200);

    // Full 0x00..0xFF binary payload
    const payload = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    const objUrl = `${bucketUrl}/replays/1/2026/12/21/bundle.rpack`;

    const putRes = await fetch(objUrl, {
      method: 'PUT',
      headers: signS3Request({
        method: 'PUT',
        url: objUrl,
        body: payload,
        headers: {
          'content-type': 'application/octet-stream',
          'x-amz-meta-session-count': '4',
        },
        accessKeyId: s3.accessKeyId,
        secretAccessKey: s3.secretAccessKey,
      }),
      body: payload,
    });
    expect(putRes.status).toBe(200);
    expect(putRes.headers.get('etag')).toBe(`"${md5Hex(payload)}"`);

    const headRes = await fetch(objUrl, {
      method: 'HEAD',
      headers: signS3Request({
        method: 'HEAD',
        url: objUrl,
        accessKeyId: s3.accessKeyId,
        secretAccessKey: s3.secretAccessKey,
      }),
    });
    expect(headRes.status).toBe(200);
    expect((await headRes.arrayBuffer()).byteLength).toBe(0);
    expect(headRes.headers.get('accept-ranges')).toBe('bytes');
    expect(headRes.headers.get('x-amz-meta-session-count')).toBe('4');

    const getRes = await fetch(objUrl, {
      method: 'GET',
      headers: signS3Request({
        method: 'GET',
        url: objUrl,
        accessKeyId: s3.accessKeyId,
        secretAccessKey: s3.secretAccessKey,
      }),
    });
    expect(getRes.status).toBe(200);
    const gotBytes = Buffer.from(await getRes.arrayBuffer());
    expect(Buffer.compare(gotBytes, payload)).toBe(0);

    // Delete twice (idempotent 204)
    for (let i = 0; i < 2; i++) {
      const delRes = await fetch(objUrl, {
        method: 'DELETE',
        headers: signS3Request({
          method: 'DELETE',
          url: objUrl,
          accessKeyId: s3.accessKeyId,
          secretAccessKey: s3.secretAccessKey,
        }),
      });
      expect(delRes.status).toBe(204);
    }

    const missingRes = await fetch(objUrl, {
      method: 'GET',
      headers: signS3Request({
        method: 'GET',
        url: objUrl,
        accessKeyId: s3.accessKeyId,
        secretAccessKey: s3.secretAccessKey,
      }),
    });
    expect(missingRes.status).toBe(404);
    expect(await missingRes.text()).toContain('<Code>NoSuchKey</Code>');
  });

  it('supports virtual-hosted-style routing (bucket.localhost & bucket.s3.localhost)', async () => {
    const s3 = await launch({ authMode: 'none' });
    const payload = Buffer.from('virtual-host-bytes', 'utf8');

    const putRes = await rawHttpRequest({
      port: s3.port,
      method: 'PUT',
      path: '/replays/vh.rpack',
      headers: {
        Host: `my-replay-bucket.localhost:${s3.port}`,
        'Content-Length': String(payload.length),
      },
      body: payload,
    });
    expect(putRes.status).toBe(200);

    const getViaS3Host = await rawHttpRequest({
      port: s3.port,
      method: 'GET',
      path: '/replays/vh.rpack',
      headers: {
        Host: `my-replay-bucket.s3.localhost:${s3.port}`,
      },
    });
    expect(getViaS3Host.status).toBe(200);
    expect(getViaS3Host.body.toString('utf8')).toBe('virtual-host-bytes');

    // Readable identically via path-style
    const pathRes = await fetch(`${s3.endpoint}/my-replay-bucket/replays/vh.rpack`);
    expect(pathRes.status).toBe(200);
    expect(await pathRes.text()).toBe('virtual-host-bytes');
  });

  it('enforces SigV4 credential format, x-amz-content-sha256, and full HMAC-SHA256 signature verification', async () => {
    const s3 = await launch({ authMode: 'verify-signature' });
    const url = `${s3.endpoint}/bkt/file.bin`;
    const body = Buffer.from('signed-body-data', 'utf8');

    // Missing Authorization -> 403 AccessDenied
    const noAuth = await fetch(url, { method: 'PUT', body });
    expect(noAuth.status).toBe(403);
    expect(await noAuth.text()).toContain('<Code>AccessDenied</Code>');

    // Unknown access key -> 403 InvalidAccessKeyId
    const badKeyHeaders = signS3Request({
      method: 'PUT',
      url,
      body,
      accessKeyId: 'wrong-key',
      secretAccessKey: s3.secretAccessKey,
    });
    const badKeyRes = await fetch(url, { method: 'PUT', headers: badKeyHeaders, body });
    expect(badKeyRes.status).toBe(403);
    expect(await badKeyRes.text()).toContain('<Code>InvalidAccessKeyId</Code>');

    // Wrong secret key -> 403 SignatureDoesNotMatch
    const badSecretHeaders = signS3Request({
      method: 'PUT',
      url,
      body,
      accessKeyId: s3.accessKeyId,
      secretAccessKey: 'wrong-secret',
    });
    const badSecretRes = await fetch(url, { method: 'PUT', headers: badSecretHeaders, body });
    expect(badSecretRes.status).toBe(403);
    expect(await badSecretRes.text()).toContain('<Code>SignatureDoesNotMatch</Code>');

    // Tampered body with hashed payload -> 400 XAmzContentSHA256Mismatch
    const goodHeaders = signS3Request({
      method: 'PUT',
      url,
      body,
      accessKeyId: s3.accessKeyId,
      secretAccessKey: s3.secretAccessKey,
    });
    const tamperedBodyRes = await fetch(url, {
      method: 'PUT',
      headers: goodHeaders,
      body: Buffer.from('tampered-body-data', 'utf8'),
    });
    expect(tamperedBodyRes.status).toBe(400);
    expect(await tamperedBodyRes.text()).toContain('<Code>XAmzContentSHA256Mismatch</Code>');

    // Valid UNSIGNED-PAYLOAD -> 200 OK
    const unsignedHeaders = signS3Request({
      method: 'PUT',
      url,
      body,
      unsignedPayload: true,
      accessKeyId: s3.accessKeyId,
      secretAccessKey: s3.secretAccessKey,
    });
    const unsignedRes = await fetch(url, { method: 'PUT', headers: unsignedHeaders, body });
    expect(unsignedRes.status).toBe(200);
    expect(s3.getStats().authFailureCount).toBe(3);
  });

  it('handles full RFC 9110 Range matrix (206 & 416) and counts only slice bytes downloaded', async () => {
    const s3 = await launch({ authMode: 'none' });
    s3.putObjectDirect('bkt', 'digits', Buffer.from('0123456789', 'ascii'));
    s3.putObjectDirect('bkt', 'empty', Buffer.alloc(0));

    const validCases: Array<[string, string, string]> = [
      ['bytes=0-0', 'bytes 0-0/10', '0'],
      ['bytes=2-5', 'bytes 2-5/10', '2345'],
      ['bytes=7-', 'bytes 7-9/10', '789'],
      ['bytes=-3', 'bytes 7-9/10', '789'],
      ['bytes=5-999', 'bytes 5-9/10', '56789'],
      ['bytes=-999', 'bytes 0-9/10', '0123456789'],
    ];

    let expectedDownloaded = 0;
    for (const [range, expectedContentRange, expectedBody] of validCases) {
      const res = await fetch(`${s3.endpoint}/bkt/digits`, {
        headers: { Range: range },
      });
      expect(res.status, range).toBe(206);
      expect(res.headers.get('content-range')).toBe(expectedContentRange);
      const text = await res.text();
      expect(text).toBe(expectedBody);
      expectedDownloaded += expectedBody.length;
    }

    const stats = s3.getStats();
    expect(stats.rangeGetCount).toBe(validCases.length);
    expect(stats.getCount).toBe(validCases.length);
    expect(stats.bytesDownloaded).toBe(expectedDownloaded);

    const invalidRanges = ['bytes=10-12', 'bytes=10-', 'bytes=5-2', 'bytes=-0', 'bytes=abc-def'];
    for (const range of invalidRanges) {
      const res = await fetch(`${s3.endpoint}/bkt/digits`, {
        headers: { Range: range },
      });
      expect(res.status, range).toBe(416);
      expect(res.headers.get('content-range')).toBe('bytes */10');
    }

    const emptyRangeRes = await fetch(`${s3.endpoint}/bkt/empty`, {
      headers: { Range: 'bytes=0-0' },
    });
    expect(emptyRangeRes.status).toBe(416);
    expect(emptyRangeRes.headers.get('content-range')).toBe('bytes */0');
    expect(parseHttpRangeHeader('bytes=0-0', 0).ok).toBe(false);
  });

  it('stores, parses (v1 & v2), and deletes S3 Lifecycle XML configurations', async () => {
    const s3 = await launch({ authMode: 'none', initialBuckets: ['replays'] });
    const url = `${s3.endpoint}/replays?lifecycle`;

    const beforeRes = await fetch(url);
    expect(beforeRes.status).toBe(404);
    expect(await beforeRes.text()).toContain('<Code>NoSuchLifecycleConfiguration</Code>');

    const v2Xml = `<?xml version="1.0" encoding="UTF-8"?>
<LifecycleConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Rule>
    <ID>replay-7d-ttl</ID>
    <Filter><Prefix>replays/</Prefix></Filter>
    <Status>Enabled</Status>
    <Expiration><Days>7</Days></Expiration>
  </Rule>
  <Rule>
    <ID>backup-v1-style</ID>
    <Prefix>backups/</Prefix>
    <Status>Enabled</Status>
    <Expiration><Days>30</Days></Expiration>
  </Rule>
</LifecycleConfiguration>`;

    const putRes = await fetch(url, { method: 'PUT', body: v2Xml });
    expect(putRes.status).toBe(200);

    const getRes = await fetch(url);
    expect(getRes.status).toBe(200);
    expect(await getRes.text()).toBe(v2Xml);

    const rules = s3.getParsedLifecycleRules('replays');
    expect(rules).toEqual([
      { id: 'replay-7d-ttl', prefix: 'replays/', status: 'Enabled', expirationDays: 7 },
      { id: 'backup-v1-style', prefix: 'backups/', status: 'Enabled', expirationDays: 30 },
    ]);

    const delRes = await fetch(url, { method: 'DELETE' });
    expect(delRes.status).toBe(204);
    expect((await fetch(url)).status).toBe(404);
  });

  it('supports ListObjectsV2 & V1 pagination, Batch Delete, Multipart Upload, telemetry, and fault injection', async () => {
    const s3 = await launch({ authMode: 'none' });
    s3.putObjectDirect('bkt', 'replays/a&1.rpack', Buffer.from('aaa'));
    s3.putObjectDirect('bkt', 'replays/b<2.rpack', Buffer.from('bbb'));
    s3.putObjectDirect('bkt', 'replays/c3.rpack', Buffer.from('ccc'));
    s3.putObjectDirect('bkt', 'backups/2026.db.zst', Buffer.from('ddd'));

    // ListObjectsV2 paginated with max-keys=2
    const page1 = await (await fetch(`${s3.endpoint}/bkt?list-type=2&prefix=replays/&max-keys=2`)).text();
    expect(page1).toContain('<IsTruncated>true</IsTruncated>');
    expect(page1).toContain('replays/a&amp;1.rpack');
    expect(page1).toContain('replays/b&lt;2.rpack');
    const tokenMatch = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(page1);
    expect(tokenMatch?.[1]).toBeDefined();

    const page2 = await (
      await fetch(
        `${s3.endpoint}/bkt?list-type=2&prefix=replays/&max-keys=2&continuation-token=${encodeURIComponent(tokenMatch?.[1] ?? '')}`,
      )
    ).text();
    expect(page2).toContain('<IsTruncated>false</IsTruncated>');
    expect(page2).toContain('replays/c3.rpack');

    // Multipart upload
    const initXml = await (await fetch(`${s3.endpoint}/bkt/backups/multi.zst?uploads`, { method: 'POST' })).text();
    const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(initXml)?.[1] ?? '';
    expect(uploadId.length).toBeGreaterThan(0);

    expect(
      (
        await fetch(`${s3.endpoint}/bkt/backups/multi.zst?partNumber=1&uploadId=${uploadId}`, {
          method: 'PUT',
          body: Buffer.from('PART1-'),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${s3.endpoint}/bkt/backups/multi.zst?partNumber=2&uploadId=${uploadId}`, {
          method: 'PUT',
          body: Buffer.from('PART2'),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${s3.endpoint}/bkt/backups/multi.zst?uploadId=${uploadId}`, {
          method: 'POST',
          body: '<CompleteMultipartUpload/>',
        })
      ).status,
    ).toBe(200);
    expect(s3.getRawObject('backups/multi.zst', 'bkt')?.toString('utf8')).toBe('PART1-PART2');

    // Fault injection scoped to replays/ prefix with Retry-After
    s3.resetStats();
    s3.injectFault({
      operation: 'PUT',
      statusCode: 503,
      keyPrefix: 'replays/',
      remaining: 2,
      retryAfterSeconds: 2,
    });

    const f1 = await fetch(`${s3.endpoint}/bkt/replays/fail1.rpack`, { method: 'PUT', body: 'x' });
    expect(f1.status).toBe(503);
    expect(f1.headers.get('retry-after')).toBe('2');
    expect(s3.getRawObject('replays/fail1.rpack', 'bkt')).toBeUndefined();

    // Unmatched prefix succeeds immediately
    const otherOk = await fetch(`${s3.endpoint}/bkt/backups/ok.bin`, { method: 'PUT', body: 'ok' });
    expect(otherOk.status).toBe(200);

    const f2 = await fetch(`${s3.endpoint}/bkt/replays/fail2.rpack`, { method: 'PUT', body: 'x' });
    expect(f2.status).toBe(503);

    // 3rd PUT to replays/ succeeds now that remaining reached 0
    const ok3 = await fetch(`${s3.endpoint}/bkt/replays/ok3.rpack`, { method: 'PUT', body: 'yes' });
    expect(ok3.status).toBe(200);
    expect(s3.getRawObject('replays/ok3.rpack', 'bkt')?.toString('utf8')).toBe('yes');
    expect(s3.getStats().faultInjectedCount).toBe(2);
    expect(s3.getStats().putCount).toBe(2);
    expect(s3.getStats().totalStoredBytes).toBeGreaterThan(0);

    // Batch Delete
    const delXml = '<Delete><Object><Key>backups/ok.bin</Key></Object></Delete>';
    const batchDelRes = await fetch(`${s3.endpoint}/bkt?delete`, { method: 'POST', body: delXml });
    expect(batchDelRes.status).toBe(200);
    expect(s3.getRawObject('backups/ok.bin', 'bkt')).toBeUndefined();

    // Clean shutdown speed check
    const closeStart = Date.now();
    await s3.close();
    expect(Date.now() - closeStart).toBeLessThan(500);
  });

  it('paginates ListObjectsV2 and ListObjectsV1 with delimiter cleanly without infinite loops', async () => {
    const s3 = await launch({ authMode: 'none' });
    s3.putObjectDirect('bkt', 'backups/1.zst', Buffer.from('b1'));
    s3.putObjectDirect('bkt', 'backups/2.zst', Buffer.from('b2'));
    s3.putObjectDirect('bkt', 'replays/a.rpack', Buffer.from('r1'));
    s3.putObjectDirect('bkt', 'replays/b.rpack', Buffer.from('r2'));
    s3.putObjectDirect('bkt', 'top.txt', Buffer.from('top'));

    // ListObjectsV2 with delimiter=/ and max-keys=1
    const v2Entries: string[] = [];
    let token = '';
    for (let page = 0; page < 10; page++) {
      const qs = new URLSearchParams({
        'list-type': '2',
        delimiter: '/',
        'max-keys': '1',
      });
      if (token !== '') {
        qs.set('continuation-token', token);
      }
      const xml = await (await fetch(`${s3.endpoint}/bkt?${qs.toString()}`)).text();
      for (const m of xml.matchAll(/<CommonPrefixes><Prefix>([^<]+)<\/Prefix><\/CommonPrefixes>/g)) {
        if (m[1] !== undefined) v2Entries.push(`prefix:${m[1]}`);
      }
      for (const m of xml.matchAll(/<Contents><Key>([^<]+)<\/Key>/g)) {
        if (m[1] !== undefined) v2Entries.push(`key:${m[1]}`);
      }
      if (!xml.includes('<IsTruncated>true</IsTruncated>')) {
        break;
      }
      const next = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1] ?? '';
      expect(next).not.toBe(token);
      token = next;
    }
    expect(v2Entries).toEqual(['prefix:backups/', 'prefix:replays/', 'key:top.txt']);

    // ListObjectsV1 with delimiter=/ and max-keys=1
    const v1Entries: string[] = [];
    let marker = '';
    for (let page = 0; page < 10; page++) {
      const qs = new URLSearchParams({
        delimiter: '/',
        'max-keys': '1',
      });
      if (marker !== '') {
        qs.set('marker', marker);
      }
      const xml = await (await fetch(`${s3.endpoint}/bkt?${qs.toString()}`)).text();
      for (const m of xml.matchAll(/<CommonPrefixes><Prefix>([^<]+)<\/Prefix><\/CommonPrefixes>/g)) {
        if (m[1] !== undefined) v1Entries.push(`prefix:${m[1]}`);
      }
      for (const m of xml.matchAll(/<Contents><Key>([^<]+)<\/Key>/g)) {
        if (m[1] !== undefined) v1Entries.push(`key:${m[1]}`);
      }
      if (!xml.includes('<IsTruncated>true</IsTruncated>')) {
        break;
      }
      const next = /<NextMarker>([^<]+)<\/NextMarker>/.exec(xml)?.[1] ?? '';
      expect(next).not.toBe(marker);
      marker = next;
    }
    expect(v1Entries).toEqual(['prefix:backups/', 'prefix:replays/', 'key:top.txt']);
  });

  it('omits Content-Encoding and object metadata on 416 InvalidRange and accepts case-insensitive BYTES= ranges', async () => {
    const s3 = await launch({ authMode: 'none' });
    const putRes = await fetch(`${s3.endpoint}/bkt/compressed.rpack`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Encoding': 'gzip',
        'x-amz-meta-secret-tag': 'meta-val',
      },
      body: Buffer.from('0123456789', 'ascii'),
    });
    expect(putRes.status).toBe(200);

    // 416 InvalidRange MUST NOT attach stale Content-Encoding: gzip, ETag, or x-amz-meta-*
    const res416 = await rawHttpRequest({
      port: s3.port,
      method: 'GET',
      path: '/bkt/compressed.rpack',
      headers: { Range: 'bytes=500-600' },
    });
    expect(res416.status).toBe(416);
    expect(res416.headers['content-encoding']).toBeUndefined();
    expect(res416.headers['etag']).toBeUndefined();
    expect(res416.headers['x-amz-meta-secret-tag']).toBeUndefined();
    expect(res416.headers['content-range']).toBe('bytes */10');
    expect(res416.body.toString('utf8')).toContain('<Code>InvalidRange</Code>');

    // Case-insensitive RFC 9110 Range unit
    expect(parseHttpRangeHeader('BYTES=0-0', 10)).toEqual({ ok: true, start: 0, end: 0 });
    const res206 = await rawHttpRequest({
      port: s3.port,
      method: 'GET',
      path: '/bkt/compressed.rpack',
      headers: { Range: 'BYTES=1-3' },
    });
    expect(res206.status).toBe(206);
    expect(res206.body.toString('ascii')).toBe('123');
    expect(res206.headers['content-encoding']).toBe('gzip');
  });

  it('decodes aws-chunked uploads for STREAMING-AWS4-HMAC-SHA256-PAYLOAD and -TRAILER and strips aws-chunked from Content-Encoding', async () => {
    const s3 = await launch({ authMode: 'validate-format' });

    const part1 = Buffer.from('HELLO\r\nWORLD', 'utf8');
    const part2 = Buffer.from([0x00, 0xff, 0x28, 0xb5, 0x2f, 0xfd]);
    const chunkedWire = Buffer.concat([
      Buffer.from(`${part1.length.toString(16)};chunk-signature=${'a'.repeat(64)}\r\n`, 'ascii'),
      part1,
      Buffer.from('\r\n', 'ascii'),
      Buffer.from(`${part2.length.toString(16)};chunk-signature=${'b'.repeat(64)}\r\n`, 'ascii'),
      part2,
      Buffer.from('\r\n', 'ascii'),
      Buffer.from(`0;chunk-signature=${'c'.repeat(64)}\r\nx-amz-checksum-crc32:AAAAAA==\r\n\r\n`, 'ascii'),
    ]);
    const expected = Buffer.concat([part1, part2]);

    for (const shaMode of [
      'STREAMING-AWS4-HMAC-SHA256-PAYLOAD',
      'STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER',
    ]) {
      const key = `stream/${shaMode}.rpack`;
      const url = `${s3.endpoint}/bkt/${key}`;
      const signed = signS3Request({
        method: 'PUT',
        url,
        accessKeyId: s3.accessKeyId,
        secretAccessKey: s3.secretAccessKey,
      });
      const res = await fetch(url, {
        method: 'PUT',
        headers: {
          ...signed,
          'x-amz-content-sha256': shaMode,
          'content-encoding': 'aws-chunked, zstd',
        },
        body: chunkedWire,
      });
      expect(res.status, shaMode).toBe(200);
      const stored = s3.getRawObject(key, 'bkt');
      expect(stored).toBeDefined();
      expect(Buffer.compare(stored ?? Buffer.alloc(0), expected)).toBe(0);

      const getRes = await rawHttpRequest({
        port: s3.port,
        method: 'GET',
        path: `/bkt/${key}`,
        headers: signS3Request({
          method: 'GET',
          url,
          accessKeyId: s3.accessKeyId,
          secretAccessKey: s3.secretAccessKey,
        }),
      });
      expect(getRes.status).toBe(200);
      expect(getRes.headers['content-encoding']).toBe('zstd');
    }
  });

  it('rejects malformed or truncated aws-chunked bodies with HTTP 400', async () => {
    const s3 = await launch({ authMode: 'none' });

    // Non-hex chunk length "5xyz"
    const badHex = Buffer.from('5xyz\r\nhello\r\n0\r\n\r\n', 'ascii');
    const rBadHex = await fetch(`${s3.endpoint}/bkt/bad-hex.bin`, {
      method: 'PUT',
      headers: {
        'x-amz-content-sha256': 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD',
        'content-encoding': 'aws-chunked',
      },
      body: badHex,
    });
    expect(rBadHex.status).toBe(400);

    // Truncated aws-chunked body missing 0-length terminator chunk
    const truncated = Buffer.from('5\r\nhello\r\n', 'ascii');
    const rTrunc = await fetch(`${s3.endpoint}/bkt/trunc.bin`, {
      method: 'PUT',
      headers: {
        'x-amz-content-sha256': 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER',
        'content-encoding': 'aws-chunked',
      },
      body: truncated,
    });
    expect(rTrunc.status).toBe(400);
    expect(s3.getRawObject('bad-hex.bin', 'bkt')).toBeUndefined();
    expect(s3.getRawObject('trunc.bin', 'bkt')).toBeUndefined();
  });

  it('rejects PUT / with 400 and handles DELETE /{bucket} cleanly without inflating object deleteCount', async () => {
    const s3 = await launch({ authMode: 'none', autoCreateBuckets: false });

    const putRoot = await fetch(`${s3.endpoint}/`, { method: 'PUT' });
    expect(putRoot.status).toBe(400);
    expect(await putRoot.text()).toContain('<Code>InvalidBucketName</Code>');
    expect(s3.listBuckets()).toEqual([]);

    expect((await fetch(`${s3.endpoint}/temp-bkt`, { method: 'PUT' })).status).toBe(200);
    s3.putObjectDirect('temp-bkt', 'item.bin', Buffer.from('x'));

    // Non-empty bucket delete -> 409 BucketNotEmpty
    const delNonEmpty = await fetch(`${s3.endpoint}/temp-bkt`, { method: 'DELETE' });
    expect(delNonEmpty.status).toBe(409);
    expect(await delNonEmpty.text()).toContain('<Code>BucketNotEmpty</Code>');
    expect(s3.getStats().deleteCount).toBe(0);

    // Delete object, then delete empty bucket -> 204
    expect((await fetch(`${s3.endpoint}/temp-bkt/item.bin`, { method: 'DELETE' })).status).toBe(204);
    expect(s3.getStats().deleteCount).toBe(1);

    const delEmpty = await fetch(`${s3.endpoint}/temp-bkt`, { method: 'DELETE' });
    expect(delEmpty.status).toBe(204);
    expect(s3.getStats().deleteCount).toBe(1); // Bucket delete does not inflate object deleteCount
    expect(s3.listBuckets()).toEqual([]);

    // Missing bucket delete -> 404 NoSuchBucket
    expect((await fetch(`${s3.endpoint}/temp-bkt`, { method: 'DELETE' })).status).toBe(404);
  });

  it('returns IsTruncated=false and omits continuation/marker tokens when max-keys=0 on non-empty buckets', async () => {
    const s3 = await launch({ authMode: 'none' });
    s3.putObjectDirect('bkt', 'replays/a.rpack', Buffer.from('a'));
    s3.putObjectDirect('bkt', 'replays/b.rpack', Buffer.from('b'));

    const v2Res = await fetch(`${s3.endpoint}/bkt?list-type=2&delimiter=/&max-keys=0`);
    expect(v2Res.status).toBe(200);
    const v2Xml = await v2Res.text();
    expect(v2Xml).toContain('<MaxKeys>0</MaxKeys>');
    expect(v2Xml).toContain('<KeyCount>0</KeyCount>');
    expect(v2Xml).toContain('<IsTruncated>false</IsTruncated>');
    expect(v2Xml).not.toContain('<NextContinuationToken>');
    expect(v2Xml).not.toContain('<Contents>');
    expect(v2Xml).not.toContain('<CommonPrefixes>');

    const v1Res = await fetch(`${s3.endpoint}/bkt?delimiter=/&max-keys=0`);
    expect(v1Res.status).toBe(200);
    const v1Xml = await v1Res.text();
    expect(v1Xml).toContain('<MaxKeys>0</MaxKeys>');
    expect(v1Xml).toContain('<IsTruncated>false</IsTruncated>');
    expect(v1Xml).not.toContain('<NextMarker>');
    expect(v1Xml).not.toContain('<Contents>');
    expect(v1Xml).not.toContain('<CommonPrefixes>');
  });
});
