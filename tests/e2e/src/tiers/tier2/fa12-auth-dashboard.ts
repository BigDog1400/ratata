import {
  assert,
  assertDefined,
  assertEqual,
  assertStatus,
} from '../../harness/assertions.js';
import type { ParsedCookie } from '../../harness/http-client.js';
import { buildGoldenWebRrwebFrame } from '../../harness/rtrp.js';
import {
  asRecord,
  bootstrapProject,
  extractEventsPage,
  extractString,
  ingestBatch,
  makeEvent,
  recentPastIso,
  uniqueId,
  waitForEventUuids,
} from '../helpers.js';
import type { E2ETestCase } from '../types.js';

function hasActiveSessionCookie(cookies: readonly ParsedCookie[]): boolean {
  const nowMs = Date.now();
  return cookies.some((c) => {
    if (c.value.trim() === '') return false;
    if (c.maxAge !== undefined && c.maxAge <= 0) return false;
    if (c.expiresMs !== undefined && c.expiresMs <= nowMs) return false;
    return true;
  });
}

function flipLastCharOfCookieHeader(cookieHeader: string): string {
  const parts = cookieHeader.split(';').map((p) => p.trim());
  const first = parts[0];
  assertDefined(first, 'session cookie header must be non-empty');
  const eqIdx = first.indexOf('=');
  assert(eqIdx > 0 && eqIdx < first.length - 1, `unexpected cookie format: "${first}"`);
  const name = first.slice(0, eqIdx);
  const val = first.slice(eqIdx + 1);
  // Flip the penultimate non-padding character using 'a' <-> 'f' (valid hex & Base64URL, flips
  // bits 2 & 0) so unpadded 43-char Base64URL 32-byte HMAC trailing padding bits never collide.
  const unpaddedLen = val.replace(/=+$/, '').length;
  const targetIdx = unpaddedLen >= 2 ? unpaddedLen - 2 : Math.max(0, unpaddedLen - 1);
  const targetChar = val.charAt(targetIdx);
  const flipped = targetChar === 'a' ? 'f' : 'a';
  return `${name}=${val.slice(0, targetIdx)}${flipped}${val.slice(targetIdx + 1)}`;
}

export const fa12AuthDashboardTier2Tests: readonly E2ETestCase[] = [
  {
    id: 'T2-FA12-01',
    name: 'Public key rat_pk_* strictly blocked across ALL admin endpoints (Bearer & X-Ratata-Api-Key)',
    description:
      'Sends a valid active rat_pk_* public write key via BOTH Authorization: Bearer and X-Ratata-Api-Key to all 14 /api/admin/* read and write endpoints (28 probes), asserting HTTP 401/403 on every probe while confirming rat_pk_* works on /api/v1/capture and rat_sk_* works on /api/admin/projects.',
    tier: 2,
    featureArea: 'FA-12',
    projectFeatures: [11],
    requirements: { requiresServer: true },
    tags: ['auth', 'security', 'key-separation', 'admin'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa12-01');
      const pid = encodeURIComponent(proj.projectId);

      const adminEndpoints: readonly {
        readonly method: 'GET' | 'POST';
        readonly path: string;
        readonly body?: Record<string, unknown>;
      }[] = [
        { method: 'GET', path: '/api/admin/projects' },
        { method: 'GET', path: `/api/admin/projects/${pid}/analytics/overview` },
        { method: 'GET', path: `/api/admin/projects/${pid}/events` },
        { method: 'GET', path: `/api/admin/projects/${pid}/persons` },
        { method: 'GET', path: `/api/admin/projects/${pid}/groups` },
        { method: 'GET', path: `/api/admin/projects/${pid}/flags` },
        { method: 'GET', path: `/api/admin/projects/${pid}/experiments` },
        { method: 'GET', path: `/api/admin/projects/${pid}/warehouse/sources` },
        { method: 'GET', path: `/api/admin/projects/${pid}/replays` },
        {
          method: 'POST',
          path: `/api/admin/projects/${pid}/sql/query`,
          body: { sql: 'SELECT 1' },
        },
        { method: 'GET', path: '/api/admin/backups' },
        { method: 'GET', path: '/api/admin/health' },
        {
          method: 'POST',
          path: `/api/admin/projects/${pid}/flags`,
          body: { key: 'pk_hijack_flag', name: 'hijack', active: true, filters: {} },
        },
        { method: 'POST', path: '/api/admin/backups/run' },
      ];

      // 28 probes: every admin endpoint tested with BOTH Bearer and X-Ratata-Api-Key
      for (const ep of adminEndpoints) {
        const resBearer = await ctx.http.request(ep.method, ep.path, {
          headers: { Authorization: `Bearer ${proj.publicKey}` },
          body: ep.body,
          captureCookies: false,
        });
        assertStatus(
          resBearer,
          [401, 403],
          `rat_pk_* Bearer blocked on ${ep.method} ${ep.path}`,
        );

        const resHeader = await ctx.http.request(ep.method, ep.path, {
          headers: { 'X-Ratata-Api-Key': proj.publicKey },
          body: ep.body,
          captureCookies: false,
        });
        assertStatus(
          resHeader,
          [401, 403],
          `rat_pk_* X-Ratata-Api-Key blocked on ${ep.method} ${ep.path}`,
        );
      }

      // Positive controls: rat_pk_* works on public capture; rat_sk_* works on admin
      const capRes = await ctx.http.capture(
        makeEvent({ event: 'pk_positive_ctrl', distinct_id: uniqueId('u'), timestamp: recentPastIso(2) }),
        { apiKey: proj.publicKey },
      );
      assertStatus(capRes, 202, 'positive control: rat_pk_* accepted on POST /api/v1/capture');

      const admRes = await ctx.http.listProjects(proj.adminAuth);
      assertStatus(admRes, 200, 'positive control: rat_sk_* accepted on GET /api/admin/projects');
    },
  },
  {
    id: 'T2-FA12-02',
    name: 'Invalid credentials & forged / tampered / empty session cookies',
    description:
      'Rejects invalid login passwords, unknown emails, and empty credentials with zero active cookies, and rejects forged, empty, unrelated, and 1-char bit-flipped session cookies with HTTP 401 across both /api/auth/me and /api/admin/projects.',
    tier: 2,
    featureArea: 'FA-12',
    projectFeatures: [11],
    requirements: { requiresServer: true },
    tags: ['auth', 'login', 'cookie', 'session', 'security'],
    async run(ctx) {
      // Sub-case A: Invalid login credentials
      ctx.http.cookieJar.clear();

      const wrongPwRes = await ctx.http.authLogin(ctx.server.adminEmail, 'WrongPassword!999');
      assertStatus(wrongPwRes, 401, 'wrong password returns 401');
      assert(!hasActiveSessionCookie(wrongPwRes.setCookies), 'wrong password must emit no active cookie');
      assertEqual(ctx.http.cookieJar.hasAny(), false, 'cookieJar remains empty after wrong password');

      const unknownEmailRes = await ctx.http.authLogin(
        'nonexistent-user@ratata.test',
        ctx.server.adminPassword,
      );
      assertStatus(unknownEmailRes, 401, 'unknown email returns 401');
      assert(!hasActiveSessionCookie(unknownEmailRes.setCookies), 'unknown email emits no active cookie');
      assertEqual(ctx.http.cookieJar.hasAny(), false, 'cookieJar empty after unknown email');

      const emptyCredsRes = await ctx.http.authLogin('', '');
      assertStatus(emptyCredsRes, [400, 401, 422], 'empty credentials rejected');
      assert(!hasActiveSessionCookie(emptyCredsRes.setCookies), 'empty creds emit no active cookie');
      assertEqual(ctx.http.cookieJar.hasAny(), false, 'cookieJar empty after empty creds');

      // Sub-case B: Forged, empty, unrelated, and bit-flipped session cookies
      const validLogin = await ctx.http.authLogin(ctx.server.adminEmail, ctx.server.adminPassword);
      assertStatus(validLogin, [200, 204], 'valid admin login');
      const realCookieHeader = ctx.http.cookieJar.toCookieHeader();
      assert(realCookieHeader.length > 0, 'valid login populated session cookie');

      const tamperedCookieHeader = flipLastCharOfCookieHeader(realCookieHeader);
      const badCookies = [
        { label: 'forged signature', header: 'ratata_session=forged.token.signature' },
        { label: 'empty session value', header: 'ratata_session=' },
        { label: 'unrelated cookie name', header: 'unrelated_cookie=abc123' },
        { label: '1-char bit-flipped valid cookie', header: tamperedCookieHeader },
      ] as const;

      for (const bad of badCookies) {
        const meRes = await ctx.http.request('GET', '/api/auth/me', {
          headers: { Cookie: bad.header },
          captureCookies: false,
        });
        assertStatus(meRes, 401, `${bad.label} rejected on /api/auth/me`);

        const projRes = await ctx.http.request('GET', '/api/admin/projects', {
          headers: { Cookie: bad.header },
          captureCookies: false,
        });
        assertStatus(projRes, 401, `${bad.label} rejected on /api/admin/projects`);
      }

      // Positive control & clean logout
      assertStatus(
        await ctx.http.authMe({ type: 'cookie', cookieHeader: realCookieHeader }),
        200,
        'untampered real cookie still valid on /api/auth/me',
      );
      assertStatus(
        await ctx.http.listProjects({ type: 'cookie', cookieHeader: realCookieHeader }),
        200,
        'untampered real cookie still valid on /api/admin/projects',
      );
      await ctx.http.authLogout({ type: 'cookie', cookieHeader: realCookieHeader });
    },
  },
  {
    id: 'T2-FA12-03',
    name: 'Bootstrap /api/auth/setup strictly locked after first admin exists',
    description:
      'Confirms the initial admin account is active, attempts to call POST /api/auth/setup with rogue credentials, asserts HTTP 403/409/404 with zero session cookies, verifies rogue login fails 401, and confirms original admin remains intact.',
    tier: 2,
    featureArea: 'FA-12',
    projectFeatures: [11],
    requirements: { requiresServer: true },
    tags: ['auth', 'setup', 'bootstrap', 'security'],
    async run(ctx) {
      // 1. Confirm existing admin account is active
      const existingLogin = await ctx.http.authLogin(
        ctx.server.adminEmail,
        ctx.server.adminPassword,
      );
      assertStatus(existingLogin, [200, 204], 'existing admin login succeeds');

      ctx.http.cookieJar.clear();

      // 2. Attempt rogue bootstrap via POST /api/auth/setup
      const rogueEmail = `${uniqueId('rogue')}@evil.test`;
      const roguePass = 'RogueAdmin!Pass999';
      const setupRes = await ctx.http.authSetup(rogueEmail, roguePass);
      assertStatus(
        setupRes,
        [403, 409, 404],
        'POST /api/auth/setup must be rejected once an admin exists',
      );
      assert(
        !hasActiveSessionCookie(setupRes.setCookies),
        'rejected /api/auth/setup must NOT emit any active session cookie',
      );
      assertEqual(ctx.http.cookieJar.hasAny(), false, 'cookieJar must stay empty after setup lock');

      // 3. Verify rogue account was NOT created
      const rogueLogin = await ctx.http.authLogin(rogueEmail, roguePass);
      assertStatus(
        rogueLogin,
        401,
        'rejected /api/auth/setup must not have created a second admin account',
      );

      // 4. Verify original admin still logs in cleanly
      const relogin = await ctx.http.authLogin(ctx.server.adminEmail, ctx.server.adminPassword);
      assertStatus(relogin, [200, 204], 'original admin account remains untouched');
    },
  },
  {
    id: 'T2-FA12-04',
    name: 'Revoked keys (rat_pk_*, rat_sk_*), rat_mcp_* admin write blocking & cross-project isolation',
    description:
      'Revokes active rat_pk_* and rat_sk_* keys and proves immediate 401 blocking across all public and admin routes, verifies rat_mcp_* is rejected on admin mutations, and proves complete cross-project event and flag isolation between Project A and Project B.',
    tier: 2,
    featureArea: 'FA-12',
    projectFeatures: [11],
    requirements: { requiresServer: true },
    tags: ['auth', 'revocation', 'mcp-scope', 'multi-tenant', 'isolation'],
    async run(ctx) {
      const projA = await bootstrapProject(ctx, 't2-fa12-04-a');
      const projB = await bootstrapProject(ctx, 't2-fa12-04-b');

      // Provision disposable rat_pk_* and rat_sk_* on Project A, confirm active, then revoke
      const dispPkRes = await ctx.http.createKey(
        projA.projectId,
        { name: 'disp-pk', kind: 'public', type: 'public', scope: 'public' },
        projA.adminAuth,
      );
      assertStatus(dispPkRes, [200, 201], 'create disposable rat_pk_*');
      const dispPkObj = asRecord(dispPkRes.json, 'dispPk');
      const dispPkId = extractString(dispPkObj, ['id', 'key_id'], 'dispPkId', { allowNumericId: true });
      const dispPk = extractString(dispPkObj, ['key', 'raw_key', 'token', 'api_key', 'secret'], 'dispPk');

      const dispSkRes = await ctx.http.createKey(
        projA.projectId,
        { name: 'disp-sk', kind: 'secret', type: 'secret', scope: 'secret' },
        projA.adminAuth,
      );
      assertStatus(dispSkRes, [200, 201], 'create disposable rat_sk_*');
      const dispSkObj = asRecord(dispSkRes.json, 'dispSk');
      const dispSkId = extractString(dispSkObj, ['id', 'key_id'], 'dispSkId', { allowNumericId: true });
      const dispSk = extractString(dispSkObj, ['key', 'raw_key', 'token', 'api_key', 'secret'], 'dispSk');

      // Confirm both work prior to revocation
      assertStatus(
        await ctx.http.capture(
          makeEvent({ event: 'pre_revoke_ok', distinct_id: uniqueId('u'), timestamp: recentPastIso(5) }),
          { apiKey: dispPk },
        ),
        202,
        'disposable rat_pk_* works before revoke',
      );
      assertStatus(
        await ctx.http.listProjects({ type: 'bearer', token: dispSk }),
        200,
        'disposable rat_sk_* works before revoke',
      );

      // Revoke both
      assertStatus(await ctx.http.deleteKey(projA.projectId, dispPkId, projA.adminAuth), [200, 204], 'revoke dispPk');
      assertStatus(await ctx.http.deleteKey(projA.projectId, dispSkId, projA.adminAuth), [200, 204], 'revoke dispSk');

      // 1. Revoked rat_pk_* blocked (401) across ALL 4 public routes
      const probeEv = makeEvent({ event: 'revoked_probe', distinct_id: uniqueId('u'), timestamp: recentPastIso(3) });
      assertStatus(await ctx.http.capture(probeEv, { apiKey: dispPk }), 401, 'revoked rat_pk_* /capture');
      assertStatus(
        await ctx.http.batch({ sent_at: new Date().toISOString(), batch: [probeEv] }, { apiKey: dispPk }),
        401,
        'revoked rat_pk_* /batch',
      );
      assertStatus(
        await ctx.http.evaluateFlags({ distinct_id: uniqueId('u') }, { apiKey: dispPk }),
        401,
        'revoked rat_pk_* /flags/evaluate',
      );
      assertStatus(
        await ctx.http.ingestReplay(
          buildGoldenWebRrwebFrame({ baseTsMs: Date.now() - 5_000 }).bytes,
          { apiKey: dispPk },
        ),
        401,
        'revoked rat_pk_* /replay/ingest',
      );

      // 2. Revoked rat_sk_* blocked (401) on admin endpoints
      const revokedSkAuth = { type: 'bearer' as const, token: dispSk };
      assertStatus(await ctx.http.listProjects(revokedSkAuth), 401, 'revoked rat_sk_* /projects');
      assertStatus(
        await ctx.http.listEvents(projA.projectId, revokedSkAuth),
        401,
        'revoked rat_sk_* /events',
      );

      // 3. rat_mcp_* strictly rejected (401/403) on ALL admin mutation endpoints
      assertStatus(
        await ctx.http.createFlag(
          projA.projectId,
          { key: 'mcp_write_attempt', name: 'bad', active: true, filters: {} },
          projA.mcpAuth,
        ),
        [401, 403],
        'rat_mcp_* blocked on POST /flags',
      );
      assertStatus(
        await ctx.http.runBackup(projA.mcpAuth),
        [401, 403],
        'rat_mcp_* blocked on POST /backups/run',
      );
      assertStatus(
        await ctx.http.createKey(
          projA.projectId,
          { name: 'mcp_key_attempt', kind: 'public', type: 'public' },
          projA.mcpAuth,
        ),
        [401, 403],
        'rat_mcp_* blocked on POST /keys',
      );
      assertStatus(
        await ctx.http.createProject({ name: 'mcp_proj_attempt' }, projA.mcpAuth),
        [401, 403],
        'rat_mcp_* blocked on POST /projects',
      );

      // 4. Cross-project scope isolation (projA vs projB)
      const isoEv = makeEvent({
        event: 'cross_proj_secret_ev',
        distinct_id: uniqueId('iso_u'),
        timestamp: recentPastIso(3),
      });
      await ingestBatch(ctx, projA, [isoEv], { context: 'T2-FA12-04 projA event' });
      await waitForEventUuids(ctx, projA, [isoEv.uuid]);

      const projBEvents = extractEventsPage(
        await ctx.http.listEvents(projB.projectId, projB.adminAuth, { limit: 100 }),
        'T2-FA12-04 projB listEvents',
      ).items;
      assert(
        !projBEvents.some((e) => e.uuid === isoEv.uuid),
        'Project A event UUID must NEVER appear in Project B',
      );

      assertStatus(
        await ctx.http.createFlag(
          projA.projectId,
          {
            key: 'only_in_proj_a',
            name: 'Only In A',
            active: true,
            filters: { groups: [{ properties: [], rollout_percentage: 100 }] },
          },
          projA.adminAuth,
        ),
        [200, 201],
        'create only_in_proj_a',
      );
      const evalBRes = await ctx.http.evaluateFlags(
        { distinct_id: 'cross_proj_actor' },
        { apiKey: projB.publicKey },
      );
      assertStatus(evalBRes, 200, 'eval flags on Project B');
      const evalBObj = asRecord(evalBRes.json, 'evalB');
      const flagsB = asRecord(evalBObj['flags'], 'evalB.flags');
      assert(
        flagsB['only_in_proj_a'] !== true,
        'Project A flag must NEVER evaluate true under Project B public key',
      );
    },
  },
  {
    id: 'T2-FA12-05',
    name: 'API 404 must NOT return Dashboard SPA index.html fallback & rat_sk_* rejected on public ingest',
    description:
      'Probes 6 nonexistent /api/v1/* and /api/admin/* paths verifying non-200 non-HTML API error responses (never SPA index.html fallback), and asserts rat_sk_*, rat_mcp_*, and missing keys are rejected on POST /api/v1/capture.',
    tier: 2,
    featureArea: 'FA-12',
    projectFeatures: [11, 24, 26],
    requirements: { requiresServer: true },
    tags: ['auth', 'spa', 'routing', '404', 'key-separation'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa12-05');
      const pid = encodeURIComponent(proj.projectId);

      // Sub-case A: Unknown /api/* routes MUST NEVER fall back to 200 text/html SPA
      const api404Probes: readonly {
        readonly label: string;
        readonly method: 'GET' | 'POST';
        readonly path: string;
        readonly headers?: Readonly<Record<string, string>>;
        readonly allowedStatuses: readonly number[];
      }[] = [
        {
          label: 'unauth GET /api/v1/does-not-exist',
          method: 'GET',
          path: '/api/v1/does-not-exist',
          allowedStatuses: [401, 404, 405],
        },
        {
          label: 'authed POST /api/v1/does-not-exist',
          method: 'POST',
          path: '/api/v1/does-not-exist',
          headers: { 'X-Ratata-Api-Key': proj.publicKey },
          allowedStatuses: [404, 405],
        },
        {
          label: 'unauth GET /api/admin/does-not-exist',
          method: 'GET',
          path: '/api/admin/does-not-exist',
          allowedStatuses: [401, 404],
        },
        {
          label: 'rat_sk_* GET /api/admin/does-not-exist',
          method: 'GET',
          path: '/api/admin/does-not-exist',
          headers: { Authorization: `Bearer ${proj.secretKey}` },
          allowedStatuses: [404],
        },
        {
          label: 'cookie GET /api/admin/does-not-exist',
          method: 'GET',
          path: '/api/admin/does-not-exist',
          headers: { Cookie: proj.adminCookie },
          allowedStatuses: [404],
        },
        {
          label: 'rat_sk_* GET /api/admin/projects/:pid/does-not-exist',
          method: 'GET',
          path: `/api/admin/projects/${pid}/does-not-exist`,
          headers: { Authorization: `Bearer ${proj.secretKey}` },
          allowedStatuses: [404],
        },
      ];

      for (const probe of api404Probes) {
        const res = await ctx.http.request(probe.method, probe.path, {
          headers: probe.headers,
          captureCookies: false,
        });
        assertStatus(res, probe.allowedStatuses, probe.label);
        const ct = (res.headers.get('content-type') ?? '').toLowerCase();
        assert(
          !ct.startsWith('text/html'),
          `[${probe.label}] Unknown /api/* route must NOT return text/html (got Content-Type: "${ct}")`,
        );
        assert(
          !/<!doctype\s+html/i.test(res.text) && !/<html[\s>]/i.test(res.text),
          `[${probe.label}] Unknown /api/* route must NOT return SPA HTML body`,
        );
      }

      // Sub-case B: rat_sk_*, rat_mcp_*, and missing keys rejected on public /api/v1/capture
      const ev = makeEvent({
        event: 'key_sep_probe',
        distinct_id: uniqueId('u'),
        timestamp: recentPastIso(3),
      });

      assertStatus(
        await ctx.http.capture(ev, { apiKey: proj.secretKey, keyTransport: 'header' }),
        [401, 403],
        'rat_sk_* via X-Ratata-Api-Key rejected on /api/v1/capture',
      );
      assertStatus(
        await ctx.http.capture(ev, { apiKey: proj.secretKey, keyTransport: 'bearer' }),
        [401, 403],
        'rat_sk_* via Bearer rejected on /api/v1/capture',
      );
      assertStatus(
        await ctx.http.capture(ev, { apiKey: proj.mcpKey, keyTransport: 'header' }),
        [401, 403],
        'rat_mcp_* via X-Ratata-Api-Key rejected on /api/v1/capture',
      );
      assertStatus(
        await ctx.http.capture(ev, { keyTransport: 'none' }),
        401,
        'missing key rejected on /api/v1/capture',
      );

      // Positive control
      assertStatus(
        await ctx.http.capture(ev, { apiKey: proj.publicKey }),
        202,
        'positive control: rat_pk_* accepted on /api/v1/capture',
      );
    },
  },
];
