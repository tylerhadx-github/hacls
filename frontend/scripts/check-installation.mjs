// Runs a TypeScript script under plain Node. There is no test framework in this repo, so this bundles the entry with
// esbuild (a Vite dependency) and imports the result. Run from frontend/:
//   yarn check:installation        -> scripts/installation.checks.ts (settings, show window, generator prefix)
//   yarn check:generator           -> scripts/generator.fixture.ts (fingerprint of the generated YAML)
// It also proves the bundled modules are free of Vue: the bundle's inputs are listed and checked.
// `__INSTALLATION__` and `__DESIGNER_WRITES__` are defined the way vite.config.ts does for a build.
import { build } from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const entry = path.resolve(root, process.argv[2] ?? 'scripts/installation.checks.ts')
const example = JSON.parse(fs.readFileSync(path.join(root, 'installation.example.json'), 'utf8'))

const result = await build({
  entryPoints: [entry],
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
  metafile: true,
  logLevel: 'warning',
  define: {
    __INSTALLATION__: JSON.stringify({ ...example, playerBaseUrl: '', songDelete: 'off' }),
    __DESIGNER_WRITES__: 'false',
  },
})

const inputs = Object.keys(result.metafile.inputs)
const forbidden = inputs.filter(i => /node_modules[\\/](vue|pinia|@vue)[\\/]/.test(i) || i.endsWith('.vue'))
if (forbidden.length > 0) {
  console.error(`The bundled modules import Vue: ${forbidden.join(', ')}`)
  process.exit(1)
}
console.log(`bundled ${inputs.length} source file(s), none from Vue`)

const code = result.outputFiles[0].text
await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
