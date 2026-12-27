import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { build } from 'vite'

const MAX_CORE_GZIP_BYTES = 12_288
const MAX_UNUSED_GZIP_BYTES = 256
const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DIST_INDEX = resolve(PKG_ROOT, 'dist/index.js')

const FORBIDDEN_CORE_TOKENS = [
  /@rrweb/,
  /\brrweb\b/i,
  /rrweb-record/i,
  /\bfflate\b/i,
  /replay-protocol/,
  /RTRP/,
  /encodeChunk/,
  /gzipSync/,
  /maskInputOptions/,
  /\bWebReplayController\b/,
]

const pkgJson = JSON.parse(readFileSync(resolve(PKG_ROOT, 'package.json'), 'utf8'))
const dotExport = pkgJson?.exports?.['.']?.import
if (dotExport !== './dist/index.js') {
  throw new Error(`package.json exports["."].import must be "./dist/index.js"; got ${String(dotExport)}`)
}
if (!existsSync(DIST_INDEX)) {
  throw new Error(`Missing built public entry ${DIST_INDEX}; run pnpm --filter @ratata/web build first`)
}

async function bundleEntry(entryPath) {
  const res = await build({
    configFile: false,
    logLevel: 'silent',
    root: PKG_ROOT,
    build: {
      write: false,
      target: 'es2022',
      lib: {
        entry: entryPath,
        formats: ['es'],
      },
      rolldownOptions: {
        output: { minify: true },
      },
    },
  })
  const outputs = (Array.isArray(res) ? res : [res]).flatMap((o) => o.output)
  const chunks = outputs.filter((c) => c.type === 'chunk')
  const entry = chunks.find((c) => c.isEntry)
  const asyncChunks = chunks.filter((c) => !c.isEntry)
  if (!entry) throw new Error(`No entry chunk produced for ${entryPath}`)
  return { entry, asyncChunks }
}

function assertCoreInvariants(label, entry, asyncChunks) {
  const rawBytes = Buffer.byteLength(entry.code, 'utf8')
  const gzipBytes = gzipSync(entry.code, { level: 9 }).byteLength
  const replayChunk = asyncChunks[0]
  const replayGzip = replayChunk ? gzipSync(replayChunk.code, { level: 9 }).byteLength : 0

  console.log(
    `[check:size] ${label}: raw=${rawBytes} B, gzip-9=${gzipBytes} B (budget < ${MAX_CORE_GZIP_BYTES} B, margin=${MAX_CORE_GZIP_BYTES - gzipBytes} B), imports=${entry.imports.length}, dynamicImports=${entry.dynamicImports.length}, asyncChunks=${asyncChunks.length} (replay gzip-9=${replayGzip} B)`,
  )

  if (gzipBytes >= MAX_CORE_GZIP_BYTES) {
    throw new Error(`${label} gzip-9 (${gzipBytes} B) exceeds < ${MAX_CORE_GZIP_BYTES} B budget!`)
  }
  if (entry.imports.length !== 0) {
    throw new Error(`${label} must have 0 eager imports; got ${entry.imports.join(', ')}`)
  }
  if (entry.dynamicImports.length !== 1 || asyncChunks.length < 1) {
    throw new Error(
      `${label} must code-split replay into exactly 1 lazy dynamic import; got dynamicImports=${entry.dynamicImports.length}, asyncChunks=${asyncChunks.length}`,
    )
  }
  for (const forbidden of FORBIDDEN_CORE_TOKENS) {
    if (forbidden.test(entry.code)) {
      throw new Error(`${label} entry leaked forbidden replay token ${forbidden}`)
    }
  }
  if (!replayChunk || !/RTRP/.test(replayChunk.code)) {
    throw new Error(`${label} lazy replay chunk missing expected RTRP replay implementation`)
  }
}

function assertUnusedInvariants(label, entry, asyncChunks) {
  const rawBytes = Buffer.byteLength(entry.code, 'utf8')
  const gzipBytes = gzipSync(entry.code, { level: 9 }).byteLength
  console.log(
    `[check:size] ${label}: raw=${rawBytes} B, gzip-9=${gzipBytes} B (budget < ${MAX_UNUSED_GZIP_BYTES} B), imports=${entry.imports.length}, dynamicImports=${entry.dynamicImports.length}, asyncChunks=${asyncChunks.length}`,
  )
  if (gzipBytes >= MAX_UNUSED_GZIP_BYTES) {
    throw new Error(`${label} gzip-9 (${gzipBytes} B) exceeds < ${MAX_UNUSED_GZIP_BYTES} B tree-shake budget!`)
  }
  if (entry.imports.length !== 0 || entry.dynamicImports.length !== 0 || asyncChunks.length !== 0) {
    throw new Error(`${label} must emit zero eager/dynamic imports when unused`)
  }
}

const tmpDir = mkdtempSync(join(tmpdir(), 'ratata-web-bundle-'))
const distSpec = JSON.stringify(DIST_INDEX)

try {
  // Shape 1: Actual "." public entrypoint (packages/sdk-web/dist/index.js)
  const shape1 = await bundleEntry(DIST_INDEX)
  assertCoreInvariants('Shape 1 (public "." dist/index.js)', shape1.entry, shape1.asyncChunks)

  // Shape 2: Minimal ratataWeb singleton consumer
  const s2Path = join(tmpDir, 'singleton.mjs')
  writeFileSync(
    s2Path,
    `import { ratataWeb } from ${distSpec};
export function boot() {
  ratataWeb.init('rat_pk_1');
  ratataWeb.capture('app_opened');
  return () => ratataWeb.startReplay();
}
`,
  )
  const shape2 = await bundleEntry(s2Path)
  assertCoreInvariants('Shape 2 (minimal ratataWeb singleton)', shape2.entry, shape2.asyncChunks)

  // Shape 3: Realistic createRatataWebClient factory consumer
  const s3Path = join(tmpDir, 'factory.mjs')
  writeFileSync(
    s3Path,
    `import { createRatataWebClient } from ${distSpec};
export function boot() {
  const client = createRatataWebClient('rat_pk_1', { host: 'https://ingest.example.com' });
  client.identify('user_1', { plan: 'pro' });
  client.capture('checkout_started', { total: 49 });
  const flag = client.getFeatureFlag('new_checkout');
  return { client, flag, replay: () => client.startReplay() };
}
`,
  )
  const shape3 = await bundleEntry(s3Path)
  assertCoreInvariants('Shape 3 (createRatataWebClient factory)', shape3.entry, shape3.asyncChunks)

  // Shape 4: Realistic full 15-method browser app consumer
  const s4Path = join(tmpDir, 'full15.mjs')
  writeFileSync(
    s4Path,
    `import { ratataWeb } from ${distSpec};
export async function runApp() {
  ratataWeb.init('rat_pk_1', { host: 'https://ingest.example.com' });
  ratataWeb.register({ app: 'web' });
  ratataWeb.registerOnce({ landing: '/home' });
  ratataWeb.unregister('old_prop');
  ratataWeb.identify('u_42', { role: 'admin' }, { signup: '2026-01-01' });
  ratataWeb.setPersonProperties({ tier: 'enterprise' }, { first_plan: 'free' });
  ratataWeb.group('company', 'acme', { seats: 25 });
  ratataWeb.capture('clicked_cta', { variant: 'a' });
  ratataWeb.screen('Dashboard', { tab: 'overview' });
  const off = ratataWeb.onFeatureFlags(() => {});
  const f = ratataWeb.getFeatureFlag('exp_a');
  const p = ratataWeb.getFeatureFlagPayload('exp_a');
  const e = ratataWeb.isFeatureEnabled('exp_a');
  await ratataWeb.flush();
  const start = () => ratataWeb.startReplay();
  const stop = () => ratataWeb.stopReplay();
  await ratataWeb.reset({ stopReplay: true });
  off();
  return { f, p, e, start, stop };
}
`,
  )
  const shape4 = await bundleEntry(s4Path)
  assertCoreInvariants('Shape 4 (full 15-method browser app)', shape4.entry, shape4.asyncChunks)

  // Shape 5: Unused import tree-shaking check
  const s5Path = join(tmpDir, 'unused.mjs')
  writeFileSync(s5Path, `import ${distSpec};\nexport const ok = 1;\n`)
  const shape5 = await bundleEntry(s5Path)
  assertUnusedInvariants('Shape 5 (unused import tree-shake)', shape5.entry, shape5.asyncChunks)
} finally {
  rmSync(tmpDir, { recursive: true, force: true })
}

console.log('[check:size] PASS: all 5 shapes strictly within budget with zero replay leakage.')
