import {
  assert,
  assertContentType,
  assertDefined,
  assertEqual,
  assertHeader,
  assertJsonObject,
  assertMatch,
  assertStatus,
} from '../../harness/assertions.js';
import {
  asRecord,
  bootstrapProject,
  extractArray,
  extractIngestAck,
  extractString,
  ingestBatch,
  isoUtcDate,
  makeEvent,
  uniqueId,
} from '../helpers.js';
import type { E2ETestCase } from '../types.js';

const SCOPED_KEY_RE = /^rat_(pk|sk|mcp)_[0-9a-fA-F]{16,}$/;

export const fa12AuthDashboardTests: readonly E2ETestCase[] = [
  {
    id: 'T1-FA12-01',
    name: 'Unauthenticated /healthz returns 200 { status: "ok" } while /api/admin/health requires credentials',
    description:
      'Verifies unauthenticated GET /healthz returns lightweight 200 { status: "ok" } with zero admin telemetry leakage, while /api/admin/health and /api/admin/projects reject unauthenticated calls with 401.',
    tier: 1,
    featureArea: 'FA-12',
    projectFeatures: [11],
    requirements: { requiresServer: true },
    tags: ['auth', 'healthz', 'isolation', 'smoke'],
    async run(ctx) {
      const healthzRes = await ctx.http.healthz();
      assertStatus(healthzRes, 200, 'T1-FA12-01 GET /healthz');
      assertContentType(healthzRes, 'application/json', 'T1-FA12-01 GET /healthz');
      const body = assertJsonObject(healthzRes, 'T1-FA12-01 /healthz body');
      assertEqual(body['status'], 'ok', '/healthz status must be "ok"');

      // Lightweight probe must NOT leak detailed admin telemetry or secrets
      for (const forbiddenField of ['projected_monthly_cost_usd', 'rss_bytes', 'api_keys'] as const) {
        assert(
          !(forbiddenField in body),
          `Unauthenticated /healthz must not expose "${forbiddenField}"`,
        );
      }

      const adminHealthRes = await ctx.http.getAdminHealth({ type: 'none' });
      assertStatus(adminHealthRes, 401, 'Unauthenticated GET /api/admin/health must return 401');

      const adminProjectsRes = await ctx.http.listProjects({ type: 'none' });
      assertStatus(adminProjectsRes, 401, 'Unauthenticated GET /api/admin/projects must return 401');
    },
  },
  {
    id: 'T1-FA12-02',
    name: 'Admin login issues HttpOnly SameSite=Lax cookie, authenticates /auth/me and /admin/projects, and logout revokes server session',
    description:
      'Logs in via POST /api/auth/login, validates HttpOnly + SameSite=Lax cookie attributes, accesses /api/auth/me and /api/admin/projects, logs out, and proves replaying the pre-logout cookie fails with 401.',
    tier: 1,
    featureArea: 'FA-12',
    projectFeatures: [11],
    requirements: { requiresServer: true },
    tags: ['auth', 'cookie', 'session', 'logout', 'smoke'],
    async run(ctx) {
      ctx.http.cookieJar.clear();

      const loginRes = await ctx.http.authLogin(ctx.server.adminEmail, ctx.server.adminPassword);
      assertStatus(loginRes, [200, 204], 'T1-FA12-02 POST /api/auth/login');
      assert(loginRes.setCookies.length >= 1, 'login must emit at least one Set-Cookie header');

      const sessionCookie = loginRes.setCookies.find((c) => c.value.trim().length > 0);
      assertDefined(sessionCookie, 'non-empty session cookie');
      assertEqual(sessionCookie.httpOnly, true, 'session cookie must be HttpOnly');
      assertDefined(sessionCookie.sameSite, 'session cookie must specify SameSite');
      assertMatch(sessionCookie.sameSite, /^lax$/i, 'session cookie must use SameSite=Lax');

      const savedCookieHeader = ctx.http.cookieJar.toCookieHeader();
      assert(savedCookieHeader.length > 0, 'cookieJar captured session cookie header');

      const meRes = await ctx.http.authMe({ type: 'cookie', cookieHeader: savedCookieHeader });
      assertStatus(meRes, 200, 'T1-FA12-02 GET /api/auth/me');
      const meBody = assertJsonObject(meRes, 'GET /api/auth/me body');
      const userObj =
        meBody['user'] !== null &&
        typeof meBody['user'] === 'object' &&
        !Array.isArray(meBody['user'])
          ? (meBody['user'] as Record<string, unknown>)
          : meBody;
      assertEqual(
        extractString(userObj, ['email'], '/api/auth/me email'),
        ctx.server.adminEmail,
        '/api/auth/me returns authenticated admin email',
      );

      const projRes = await ctx.http.listProjects({
        type: 'cookie',
        cookieHeader: savedCookieHeader,
      });
      assertStatus(projRes, 200, 'T1-FA12-02 cookie-authenticated GET /api/admin/projects');

      const logoutRes = await ctx.http.authLogout({
        type: 'cookie',
        cookieHeader: savedCookieHeader,
      });
      assertStatus(logoutRes, [200, 204], 'T1-FA12-02 POST /api/auth/logout');

      // Replay the exact pre-logout cookie header to prove genuine server-side revocation
      const meAfterLogout = await ctx.http.authMe({
        type: 'cookie',
        cookieHeader: savedCookieHeader,
      });
      assertStatus(
        meAfterLogout,
        401,
        'Pre-logout session cookie must be rejected with 401 on /api/auth/me',
      );

      const projAfterLogout = await ctx.http.listProjects({
        type: 'cookie',
        cookieHeader: savedCookieHeader,
      });
      assertStatus(
        projAfterLogout,
        401,
        'Pre-logout session cookie must be rejected with 401 on /api/admin/projects',
      );
    },
  },
  {
    id: 'T1-FA12-03',
    name: 'Scoped API key creation (rat_pk_*, rat_sk_*, rat_mcp_*) and immediate revocation on DELETE',
    description:
      'Validates scoped key prefixes, verifies GET .../keys never returns raw secrets (SHA-256 hash-only storage), revokes disposable public & secret keys via DELETE, and confirms immediate 401 while original keys continue working.',
    tier: 1,
    featureArea: 'FA-12',
    projectFeatures: [11],
    requirements: { requiresServer: true },
    tags: ['auth', 'api-keys', 'revocation', 'smoke'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't1-fa12-03');

      assertMatch(proj.publicKey, SCOPED_KEY_RE, 'public key format');
      assertMatch(proj.secretKey, SCOPED_KEY_RE, 'secret key format');
      assertMatch(proj.mcpKey, SCOPED_KEY_RE, 'mcp key format');
      assert(proj.publicKey.startsWith('rat_pk_'), 'publicKey starts with rat_pk_');
      assert(proj.secretKey.startsWith('rat_sk_'), 'secretKey starts with rat_sk_');
      assert(proj.mcpKey.startsWith('rat_mcp_'), 'mcpKey starts with rat_mcp_');

      // Create disposable public & secret keys
      const tempPkRes = await ctx.http.createKey(
        proj.projectId,
        { name: 'disposable-pk', kind: 'public', type: 'public', scope: 'public' },
        proj.adminAuth,
      );
      assertStatus(tempPkRes, [200, 201], 'create disposable public key');
      const tempPkBody = assertJsonObject(tempPkRes, 'disposable public key body');
      const tempPkId = extractString(tempPkBody, ['id', 'key_id'], 'tempPk.id', {
        allowNumericId: true,
      });
      const tempPkRaw = extractString(
        tempPkBody,
        ['key', 'raw_key', 'token', 'api_key', 'secret'],
        'tempPk.key',
      );
      assert(tempPkRaw.startsWith('rat_pk_'), 'tempPkRaw starts with rat_pk_');

      const tempSkRes = await ctx.http.createKey(
        proj.projectId,
        { name: 'disposable-sk', kind: 'secret', type: 'secret', scope: 'secret' },
        proj.adminAuth,
      );
      assertStatus(tempSkRes, [200, 201], 'create disposable secret key');
      const tempSkBody = assertJsonObject(tempSkRes, 'disposable secret key body');
      const tempSkId = extractString(tempSkBody, ['id', 'key_id'], 'tempSk.id', {
        allowNumericId: true,
      });
      const tempSkRaw = extractString(
        tempSkBody,
        ['key', 'raw_key', 'token', 'api_key', 'secret'],
        'tempSk.key',
      );
      assert(tempSkRaw.startsWith('rat_sk_'), 'tempSkRaw starts with rat_sk_');

      // GET .../keys must list keys WITHOUT returning raw secret strings (SHA-256 storage invariant)
      const listKeysRes = await ctx.http.listKeys(proj.projectId, proj.adminAuth);
      assertStatus(listKeysRes, 200, 'T1-FA12-03 listKeys');
      const keyRows = extractArray(listKeysRes.json, ['keys', 'items', 'data', 'results'], 'keys');
      assert(keyRows.length >= 5, `Expected >= 5 keys listed, got ${keyRows.length}`);
      assert(
        !listKeysRes.text.includes(tempPkRaw),
        'GET .../keys must NEVER expose full raw public key after creation',
      );
      assert(
        !listKeysRes.text.includes(tempSkRaw),
        'GET .../keys must NEVER expose full raw secret key after creation',
      );

      // Verify both disposable keys work before revocation
      const capBefore = await ctx.http.capture(
        makeEvent({ event: 'key_probe_before', distinct_id: uniqueId('kp') }),
        { apiKey: tempPkRaw, keyTransport: 'header' },
      );
      extractIngestAck(capBefore, 'tempPk capture before revocation');

      const flagsBefore = await ctx.http.listFlags(proj.projectId, {
        type: 'bearer',
        token: tempSkRaw,
      });
      assertStatus(flagsBefore, 200, 'tempSk listFlags before revocation');

      // Revoke both disposable keys
      const delPkRes = await ctx.http.deleteKey(proj.projectId, tempPkId, proj.adminAuth);
      assertStatus(delPkRes, [200, 204], 'DELETE disposable public key');

      const delSkRes = await ctx.http.deleteKey(proj.projectId, tempSkId, proj.adminAuth);
      assertStatus(delSkRes, [200, 204], 'DELETE disposable secret key');

      // Immediately verify 401 for both revoked keys
      const capAfter = await ctx.http.capture(
        makeEvent({ event: 'key_probe_after', distinct_id: uniqueId('kp') }),
        { apiKey: tempPkRaw, keyTransport: 'header' },
      );
      assertStatus(capAfter, 401, 'revoked public key must immediately return 401');

      const flagsAfter = await ctx.http.listFlags(proj.projectId, {
        type: 'bearer',
        token: tempSkRaw,
      });
      assertStatus(flagsAfter, 401, 'revoked secret key must immediately return 401');

      // Original non-revoked keys must continue working
      const origPkCheck = await ctx.http.capture(
        makeEvent({ event: 'orig_pk_still_valid', distinct_id: uniqueId('kp') }),
        { apiKey: proj.publicKey, keyTransport: 'header' },
      );
      extractIngestAck(origPkCheck, 'original public key still valid');

      const origSkCheck = await ctx.http.listFlags(proj.projectId, proj.adminAuth);
      assertStatus(origSkCheck, 200, 'original secret key still valid');
    },
  },
  {
    id: 'T1-FA12-04',
    name: 'Embedded Dashboard SPA serves index.html, immutable /assets/* bundles, and SPA deep-route fallback',
    description:
      'Verifies rust-embed SPA serving at GET /, immutable Cache-Control on /assets/* bundles, SPA fallback with no-cache on /funnels and /replays/demo-123, and non-HTML 401/404 on unknown /api/* routes.',
    tier: 1,
    featureArea: 'FA-12',
    projectFeatures: [24, 25, 26],
    requirements: { requiresServer: true, requiresDashboardDist: true },
    tags: ['dashboard', 'spa', 'rust-embed', 'assets'],
    async run(ctx) {
      const rootRes = await ctx.http.getPath('/');
      assertStatus(rootRes, 200, 'GET /');
      assertContentType(rootRes, 'text/html', 'GET /');
      assertMatch(rootRes.text, /<!doctype\s+html/i, 'index.html contains DOCTYPE');
      assertMatch(rootRes.text, /id=["'](?:root|app)["']/i, 'index.html contains SPA mount root');

      const assetMatch = /(?:src|href)=["'](\/assets\/[^"']+)["']/i.exec(rootRes.text);
      assertDefined(assetMatch?.[1], 'index.html must reference at least one /assets/* bundle');
      const assetPath = assetMatch[1];

      const assetRes = await ctx.http.getPath(assetPath);
      assertStatus(assetRes, 200, `GET ${assetPath}`);
      assert(assetRes.rawBody.byteLength > 0, `Asset ${assetPath} must be non-empty`);
      assertHeader(assetRes, 'cache-control', /public/i, `${assetPath} Cache-Control public`);
      assertHeader(
        assetRes,
        'cache-control',
        /max-age=31536000/i,
        `${assetPath} Cache-Control max-age=31536000`,
      );
      assertHeader(assetRes, 'cache-control', /immutable/i, `${assetPath} Cache-Control immutable`);

      for (const spaRoute of ['/funnels', '/replays/demo-123'] as const) {
        const routeRes = await ctx.http.getPath(spaRoute);
        assertStatus(routeRes, 200, `SPA deep route GET ${spaRoute}`);
        assertContentType(routeRes, 'text/html', `SPA deep route GET ${spaRoute}`);
        assertEqual(routeRes.text, rootRes.text, `${spaRoute} must return exact index.html fallback`);
        assertHeader(
          routeRes,
          'cache-control',
          /no-cache/i,
          `${spaRoute} Cache-Control must include no-cache`,
        );
      }

      const missingApiRes = await ctx.http.getPath('/api/v1/does-not-exist-probe');
      assertStatus(
        missingApiRes,
        [401, 404],
        'Unknown /api/* route must return 401/404 and never SPA 200 text/html',
      );
      const apiContentType = (missingApiRes.headers.get('content-type') ?? '').toLowerCase();
      assert(
        !apiContentType.startsWith('text/html'),
        `Unknown /api/* route must not return text/html, got "${apiContentType}"`,
      );
    },
  },
  {
    id: 'T1-FA12-05',
    name: 'Dashboard API data-flow smoke across all 10 core product view endpoints using session cookie',
    description:
      'Authenticates strictly via HttpOnly dashboard session cookie (zero Bearer headers) and exercises all 12 core dashboard read endpoints covering all 10 product views.',
    tier: 1,
    featureArea: 'FA-12',
    projectFeatures: [11, 24, 25],
    requirements: { requiresServer: true },
    tags: ['dashboard', 'cookie-auth', 'views-smoke'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't1-fa12-05');

      // Seed 1 realistic event with group & person properties
      await ingestBatch(
        ctx,
        proj,
        [
          makeEvent({
            event: '$pageview',
            distinct_id: uniqueId('dash_usr'),
            properties: {
              $groups: { company: 'acme' },
              $set: { email: 'dash@example.com' },
              $pathname: '/dashboard',
            },
          }),
        ],
        { context: 'T1-FA12-05 seed' },
      );

      // Fresh cookie-only authentication
      ctx.http.cookieJar.clear();
      const loginRes = await ctx.http.authLogin(ctx.server.adminEmail, ctx.server.adminPassword);
      assertStatus(loginRes, [200, 204], 'T1-FA12-05 dashboard login');
      const cookieOnly = { type: 'cookie' as const };
      const dateQuery = { date_from: isoUtcDate(7), date_to: isoUtcDate(0) };

      const checks = [
        { name: 'overview', req: () => ctx.http.getOverview(proj.projectId, cookieOnly, dateQuery) },
        {
          name: 'trends',
          req: () =>
            ctx.http.getTrends(proj.projectId, cookieOnly, {
              ...dateQuery,
              event: '$pageview',
              interval: 'day',
            }),
        },
        {
          name: 'acquisition',
          req: () => ctx.http.getAcquisition(proj.projectId, cookieOnly, dateQuery),
        },
        { name: 'flags', req: () => ctx.http.listFlags(proj.projectId, cookieOnly) },
        { name: 'experiments', req: () => ctx.http.listExperiments(proj.projectId, cookieOnly) },
        { name: 'events', req: () => ctx.http.listEvents(proj.projectId, cookieOnly, { limit: 20 }) },
        { name: 'persons', req: () => ctx.http.listPersons(proj.projectId, cookieOnly, { limit: 20 }) },
        { name: 'groups', req: () => ctx.http.listGroups(proj.projectId, cookieOnly, { limit: 20 }) },
        { name: 'cohorts', req: () => ctx.http.listCohorts(proj.projectId, cookieOnly) },
        { name: 'replays', req: () => ctx.http.listReplays(proj.projectId, cookieOnly) },
        { name: 'sql/schema', req: () => ctx.http.getSqlSchema(proj.projectId, cookieOnly) },
        { name: 'health', req: () => ctx.http.getAdminHealth(cookieOnly) },
      ] as const;

      for (const check of checks) {
        const res = await check.req();
        assertStatus(res, 200, `Dashboard view endpoint "${check.name}" via session cookie`);
        assertContentType(res, 'application/json', `Dashboard view "${check.name}" Content-Type`);
        assert(
          res.json !== undefined && res.json !== null,
          `Dashboard view "${check.name}" must return valid non-null JSON`,
        );
        // Ensure top-level is either object or array
        assert(
          typeof res.json === 'object',
          `Dashboard view "${check.name}" JSON must be object or array`,
        );
        if (!Array.isArray(res.json)) {
          asRecord(res.json, `Dashboard view "${check.name}"`);
        }
      }
    },
  },
];
