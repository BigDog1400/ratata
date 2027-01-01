import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const web = fileURLToPath(new URL('..', import.meta.url))
const require = createRequire(import.meta.url)
const sdk = require('../package.json')
const core = require('../../sdk-core/package.json')
const protocol = require('../../replay-protocol/package.json')
const tag = `web-v${sdk.version}`
if (process.argv[2] !== undefined && process.argv[2] !== tag) {
  throw new Error(`Expected tag ${tag}, received ${process.argv[2]}`)
}

const internal = new Map([
  [core.name, 'internal/core'],
  [protocol.name, 'internal/replay-protocol'],
])
const dependencies = {}
for (const pkg of [sdk, core, protocol]) {
  for (const [name, version] of Object.entries(pkg.dependencies ?? {})) {
    if (internal.has(name)) continue
    if (version.startsWith('workspace:') || (dependencies[name] && dependencies[name] !== version)) {
      throw new Error(`Unresolved dependency ${name}@${version} in ${pkg.name}`)
    }
    dependencies[name] = version
  }
}

// TypeScript resolves paths for checking but keeps the original specifiers in JS and declarations.
// Change only import/export specifiers, leaving SDK identifiers in event payloads intact.
function linkInternalModules(dist) {
  for (const file of readdirSync(dist, { recursive: true })) {
    if (!file.endsWith('.js') && !file.endsWith('.d.ts')) continue
    const path = join(dist, file)
    const original = readFileSync(path, 'utf8')
    let output = original
    for (const ref of ts.preProcessFile(original, true, true).importedFiles.reverse()) {
      const target = internal.get(ref.fileName)
      if (!target) continue
      const entry = join(dist, target, 'index.js')
      const specifier = relative(dirname(path), entry).split(sep).join('/')
      const local = specifier.startsWith('.') ? specifier : `./${specifier}`
      output = output.slice(0, ref.pos + 1) + local + output.slice(ref.end + 1)
    }
    if (output !== original) writeFileSync(path, output)
  }
}

const stage = mkdtempSync(join(tmpdir(), 'ratata-web-pack-'))
try {
  const emit = join(stage, 'emit')
  const pkg = join(stage, 'package')
  const dist = join(pkg, 'dist')
  const destination = join(web, 'dist')
  execFileSync(process.execPath, [
    require.resolve('typescript/bin/tsc'), '-p', join(web, 'tsconfig.release.json'), '--outDir', emit,
  ], { stdio: 'inherit' })

  mkdirSync(pkg)
  renameSync(join(emit, 'sdk-web/src'), dist)
  mkdirSync(join(dist, 'internal'))
  renameSync(join(emit, 'sdk-core/src'), join(dist, internal.get(core.name)))
  renameSync(join(emit, 'replay-protocol/src'), join(dist, internal.get(protocol.name)))
  linkInternalModules(dist)

  const { name, version, type, sideEffects, exports, types, files } = sdk
  const manifest = {
    name, version, private: true, type, sideEffects, exports, types, files,
    license: require('../../../package.json').license,
    repository: { type: 'git', url: 'git+https://github.com/BigDog1400/ratata.git', directory: 'packages/sdk-web' },
    dependencies,
  }
  writeFileSync(join(pkg, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
  mkdirSync(destination, { recursive: true })
  const [result] = JSON.parse(execFileSync('npm', [
    'pack', '--ignore-scripts', '--json', '--pack-destination', destination,
  ], { cwd: pkg, encoding: 'utf8' }))
  console.log(`${result.filename} (${result.size} bytes)\n${result.integrity}`)
} finally {
  rmSync(stage, { recursive: true, force: true })
}
