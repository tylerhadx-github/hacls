/**
 * Generate royalty-free demo audio, then build the GitHub Pages static site (DEMO_PAGES=1).
 * Output: demo/dist/ (served at https://tylerhadx-github.github.io/hacls/).
 */
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const frontend = path.join(root, 'frontend')

const run = (command, args, cwd) => {
  const result = spawnSync(command, args, {
    cwd,
    stdio: 'inherit',
    env: process.env,
    shell: process.platform === 'win32'
  })
  if (result.status !== 0) {
    process.exit(result.status ?? 1)
  }
}

const py = process.platform === 'win32' ? 'python' : 'python3'
let audio = spawnSync(py, ['scripts/generate-demo-audio.py'], {
  cwd: root,
  stdio: 'inherit',
  shell: process.platform === 'win32'
})
if (audio.status !== 0 && py === 'python3') {
  audio = spawnSync('python', ['scripts/generate-demo-audio.py'], {
    cwd: root,
    stdio: 'inherit',
    shell: process.platform === 'win32'
  })
}
if (audio.status !== 0) {
  console.error('Failed to generate demo/audio/demo-clip.wav')
  process.exit(audio.status ?? 1)
}

process.env.DEMO_PAGES = '1'
delete process.env.HACLS_BUILD
run('yarn', ['build'], frontend)
console.log('Pages demo ready at demo/dist/')
