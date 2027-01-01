import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const sdk = createRequire(import.meta.url)('../package.json')
const archive = new URL(`../dist/ratata-web-${sdk.version}.tgz`, import.meta.url)
const source = process.argv[2] ?? `file:${fileURLToPath(archive)}`
const cwd = mkdtempSync(join(tmpdir(), 'ratata-web-consumer-'))
const options = {
  cwd,
  stdio: 'inherit',
  env: { ...process.env, NODE_PATH: '', npm_config_cache: join(cwd, '.npm') },
}

try {
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({
    private: true,
    type: 'module',
    dependencies: { '@ratata/web': source },
    devDependencies: { typescript: sdk.devDependencies.typescript },
  }))
  execFileSync('npm', ['install', '--ignore-scripts', '--include=dev', '--no-audit', '--no-fund'], options)

  const lock = JSON.parse(readFileSync(join(cwd, 'package-lock.json'), 'utf8'))
  const installed = lock.packages['node_modules/@ratata/web']
  assert.equal(installed.version, sdk.version)
  if (source.startsWith('https://')) assert.equal(installed.resolved, source)
  assert.match(installed.integrity, /^sha512-/)
  assert.doesNotMatch(JSON.stringify(lock), /workspace:|@ratata\/(core|replay-protocol)/)

  writeFileSync(join(cwd, 'consumer.ts'), `
    import { createRatataWebClient, RatataWebClient, type FlagValue, type IngestBatch,
      type FlagsEvaluateResponse } from '@ratata/web'
    import { encodeWebChunkSync, type WebChunkMeta } from '@ratata/web/replay'
    const client: RatataWebClient = createRatataWebClient()
    export const flag = (result: FlagsEvaluateResponse, key: string): FlagValue => result.flags[key]
    export const events = (batch: IngestBatch) => batch.batch.map(item => item.event)
    export const encode = (meta: WebChunkMeta) => encodeWebChunkSync(meta, [])
    export { client }
  `)
  // Use the DOM from TypeScript. rrweb also installs legacy ambient @types/css-font-loading-module.
  writeFileSync(join(cwd, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { strict: true, target: 'ES2022', types: [], skipLibCheck: false },
  }))
  for (const [module, resolution] of [['NodeNext', 'NodeNext'], ['ESNext', 'Bundler']]) {
    execFileSync(process.execPath, [
      'node_modules/typescript/bin/tsc', '--noEmit', '--module', module, '--moduleResolution', resolution,
    ], options)
  }

  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { registerHooks } from 'node:module'
    const loaded = new Set()
    registerHooks({
      resolve(specifier, context, next) {
        loaded.add(specifier)
        return next(specifier, context)
      },
    })
    const sdk = await import('@ratata/web')
    assert.equal(sdk.SDK_VERSION, process.argv[1])
    const client = sdk.createRatataWebClient('test_key', {
      persistence: 'memory', online: false, preloadFeatureFlags: false, flushIntervalMs: 0,
    })
    assert.ok(client instanceof sdk.RatataWebClient)
    await client.ready()
    assert.equal(client.capture('release_check').event, 'release_check')
    await client.shutdown({ flush: false })
    assert.ok(!loaded.has('@rrweb/record') && !loaded.has('fflate'), 'Replay was loaded eagerly')

    const replay = await import('@ratata/web/replay')
    assert.equal(replay.WEB_REPLAY_SDK_VER, 'web-' + sdk.SDK_VERSION)
    assert.ok(loaded.has('@rrweb/record') && loaded.has('fflate'))
    const bytes = replay.encodeWebChunkSync({
      sessionId: '92e8f554-4cb9-45b7-a07b-305108a82df7', windowId: '65093068-4539-4123-9d14-fc8d770d9ecf',
      chunkSeq: 0, isFinal: true, viewportW: 320, viewportH: 480, densityX100: 100, orientation: 'portrait',
    }, [{ type: 4, timestamp: 1700000000000, data: {} }])
    assert.ok(bytes.length > 0)
  `, sdk.version], options)
  console.log(`Verified ${installed.resolved}\n${installed.integrity}`)
} finally {
  rmSync(cwd, { recursive: true, force: true })
}
