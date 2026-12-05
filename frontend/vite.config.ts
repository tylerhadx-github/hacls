import { defineConfig, loadEnv, type Plugin } from 'vite'
import vue from '@vitejs/plugin-vue'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import dns from 'node:dns'
import {
  buildInstallation,
  forBuild,
  isIpv4Literal,
  isPrivateAddress,
  isPrivateHost as isPrivateHaHost,
  validatePlayerUrl,
  type InstallationSettings,
} from './src/services/installationSettings'
import {
  createHaWriteGuardPlugin,
  createPreviewGuardPlugin,
  parseHaUrl,
  stripProxyRequestBrowserHeaders,
  stripProxyResponseCors,
} from './vite-plugins/haWriteGuard'

/** Read a JSON file next to `vite.config.ts`. `undefined` when absent; a generic error when it is not JSON. */
const readJsonFile = (file: string): unknown => {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error(`${path.basename(file)} could not be read`)
  }
  try {
    return JSON.parse(text)
  } catch {
    // JSON.parse text can quote the file; say only which file and that it is not valid JSON.
    throw new Error(`${path.basename(file)} is not valid JSON`)
  }
}

/**
 * Load and validate the installation settings: the committed `installation.example.json`, then the optional
 * git-ignored `installation.local.json` on top (ADR-008 0.1). An absent local file is normal. An invalid file stops
 * the server or the build with the key paths and rules, never the values.
 */
const loadInstallation = (): InstallationSettings => {
  const root = path.dirname(fileURLToPath(import.meta.url))
  const example = readJsonFile(path.join(root, 'installation.example.json'))
  if (example === undefined) throw new Error('frontend/installation.example.json is missing')
  const result = buildInstallation(example, readJsonFile(path.join(root, 'installation.local.json')))
  if (!result.ok) {
    throw new Error(`Invalid installation settings:\n  ${result.errors.join('\n  ')}`)
  }
  return result.settings
}

/** A hostname that is not a literal IP must resolve to private addresses only; the check needs DNS, so it lives here. */
const resolvesOnlyToPrivate = async (hostname: string): Promise<boolean> => {
  const host = hostname.replace(/^\[|\]$/g, '')
  if (isIpv4Literal(host) || host === '::1') return true
  try {
    const addresses = await dns.promises.lookup(host, { all: true })
    return addresses.length > 0 && addresses.every(a => isPrivateAddress(a.address))
  } catch {
    return false
  }
}

/**
 * The player URL for the dev proxy: `PLAYER_URL` from the environment overrides `playerBaseUrl` from the settings,
 * and both go through the same validator. Returns `''` when neither is set (then `/player-api` answers 503).
 * Errors name the setting, never the value.
 */
const resolvePlayerUrl = async (envValue: string | undefined, fileValue: string): Promise<string> => {
  const fromEnv = (envValue ?? '').trim()
  const [source, value] = fromEnv !== '' ? ['PLAYER_URL', fromEnv] : ['playerBaseUrl', fileValue]
  if (value === '') return ''
  const result = validatePlayerUrl(value)
  if (!result.ok) throw new Error(`${source} is not acceptable: ${result.error}`)
  if (!(await resolvesOnlyToPrivate(result.hostname))) {
    throw new Error(`${source} is not acceptable: the host must resolve to private addresses only`)
  }
  return result.value
}

/** `/player-api` when no player URL is configured: a small JSON 503, never a fallback address. */
const playerNotConfigured = (): Plugin => ({
  name: 'player-not-configured',
  apply: 'serve',
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      const url = req.url ?? ''
      if (url !== '/player-api' && !url.startsWith('/player-api/') && !url.startsWith('/player-api?')) return next()
      res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({ error: 'player not configured' }))
    })
  }
})

// https://vitejs.dev/config/
export default defineConfig(async ({ command, mode, isPreview }) => {
  const root = path.dirname(fileURLToPath(import.meta.url))
  // Validated, non-secret, and the same for every command. A build never depends on .env.local or on
  // installation.local.json being present (an absent local file is normal).
  const installation = loadInstallation()

  // HACLS_BUILD=1 builds the Designer for the Home Assistant integration: relative asset URLs, so it works under
  // /hacls_static/designer/, and output goes into the integration folder instead of the .NET wwwroot.
  // DEMO_PAGES=1 builds the static GitHub Pages 3D demo (no HA); mutually exclusive with HACLS_BUILD.
  const hacsBuild = process.env.HACLS_BUILD === '1'
  const demoPages = process.env.DEMO_PAGES === '1'
  if (hacsBuild && demoPages) {
    throw new Error('Set only one of HACLS_BUILD=1 or DEMO_PAGES=1')
  }

  const build = {
    outDir: demoPages
      ? '../demo/dist'
      : hacsBuild
        ? '../custom_components/hacls/www/designer'
        : '../backend/AudioAnalyzer.Api/wwwroot',
    emptyOutDir: true,
    chunkSizeWarningLimit: 1000, // three-vendor is ~0.7 MB minified by design
    rollupOptions: {
      output: {
        // Keep three.js (large, rarely changes) out of the main bundle.
        manualChunks(id: string) {
          if (id.includes('node_modules/three/') || id.includes('node_modules/three\\')) {
            return 'three-vendor'
          }
        }
      }
    }
  }

  /** Copy scrubbed demo fixtures + generated WAV into demo/dist/demo/ after the bundle writes. */
  const copyDemoAssets = (): Plugin => ({
    name: 'copy-demo-assets',
    apply: 'build',
    closeBundle() {
      if (!demoPages) return
      const dest = path.resolve(root, '../demo/dist/demo')
      fs.mkdirSync(dest, { recursive: true })
      const fixture = path.resolve(root, '../demo/fixtures/house-lights.json')
      const audio = path.resolve(root, '../demo/audio/demo-clip.wav')
      if (!fs.existsSync(fixture)) throw new Error('demo/fixtures/house-lights.json is missing')
      if (!fs.existsSync(audio)) {
        throw new Error('demo/audio/demo-clip.wav is missing — run python scripts/generate-demo-audio.py first')
      }
      fs.copyFileSync(fixture, path.join(dest, 'house-lights.json'))
      fs.copyFileSync(audio, path.join(dest, 'demo-clip.wav'))
    }
  })

  // Vite refuses to serve these even from a path the page asks for. Setting `deny` replaces Vite's default
  // list, so the defaults (.env, .env.*, *.{crt,pem}) are repeated; the rest keeps local secrets, write-path
  // plugins, backups, exports, and anything named *.local out of reach.
  const fsDeny = [
    '.env', '.env.*', '*.{crt,pem}', '*.key', '*.pfx', '**/.git/**',
    '**/.ha-backups/**', '**/.ha-exports/**', '**/installation.local.json',
    '**/vite-plugins/**', '**/*.local', '**/*.local.*',
    '**/*~[0-9]*', '**/*~[0-9]*/**'
  ]

  // The backend API proxy, relative `/api/...` calls only (the audio upload in dev goes straight to :5000).
  const apiProxy = {
    target: 'http://localhost:5000',
    changeOrigin: true,
    configure: (proxy: Parameters<typeof stripProxyResponseCors>[0] & Parameters<typeof stripProxyRequestBrowserHeaders>[0]) => {
      stripProxyRequestBrowserHeaders(proxy)
      stripProxyResponseCors(proxy)
    }
  }

  // Every build and preview inlines the settings with `playerBaseUrl` "" and `songDelete` "off", and no write flag,
  // whatever the settings files say (ADR-008 0.1, ADR-007 section 7).
  // HACLS build: the integration serves same-origin authenticated views under /api/hacls/ (see
  // custom_components/hacls/http.py), which carry the user's own Home Assistant login. No pasted token, no
  // URL to type. The Designer auto-connects to them; the token dialog only appears elsewhere.
  const hacsDefines = hacsBuild
    ? {
        __HA_DEV_URL__: JSON.stringify(''),
        __HA_DEV_TOKEN_SET__: JSON.stringify(false),
        __HA_SESSION_MODE__: JSON.stringify(true),
        __HA_SESSION_BASE__: JSON.stringify('/api')
      }
    : {}
  const buildDefine = {
    __HA_DEV_URL__: JSON.stringify(''),
    __HA_DEV_TOKEN_SET__: JSON.stringify(false),
    // Defaults for non-HACLS builds; the HACLS build overrides both below.
    __HA_SESSION_MODE__: JSON.stringify(false),
    __HA_SESSION_BASE__: JSON.stringify(''),
    __DEMO_PAGES__: JSON.stringify(demoPages),
    ...hacsDefines,
    __INSTALLATION__: JSON.stringify(forBuild(installation)),
    __DESIGNER_WRITES__: JSON.stringify(false)
  }

  // A production build reads no .env file and registers no proxy: nothing in wwwroot can carry a token or a LAN URL.
  if (command !== 'serve') {
    return {
      base: demoPages ? '/hacls/' : hacsBuild ? './' : '/',
      plugins: [vue(), ...(demoPages ? [copyDemoAssets()] : [])],
      define: buildDefine,
      build
    }
  }

  // `vite preview` serves the built files and, in production code, only needs `/api`. It reads no .env, has no
  // Home Assistant or player proxy (and so no token), and gets the transport/static guard.
  if (isPreview) {
    return {
      plugins: [createPreviewGuardPlugin(), vue()],
      define: buildDefine,
      preview: { cors: false, proxy: { '/api': apiProxy } },
      build
    }
  }

  // Local demo preview without Home Assistant credentials.
  if (demoPages) {
    return {
      base: '/',
      plugins: [vue()],
      define: buildDefine,
      server: { port: 5173, cors: false, fs: { deny: fsDeny } },
      build
    }
  }

  // Non-VITE_ names are read here only (Node side) and are never exposed to the browser bundle.
  const env = loadEnv(mode, process.cwd(), '')
  // HA_URL has no fallback: `yarn dev` needs it, a build never reads it. The messages name the variable, not the value.
  const rawHaUrl = (env.HA_URL || env.VITE_HA_URL || '').trim()
  if (rawHaUrl === '') throw new Error('HA_URL is not set. Add HA_URL=http://<home-assistant-host>:8123 in frontend/.env.local or the environment (yarn dev needs it).')
  const haParsed = parseHaUrl(rawHaUrl)
  if (!haParsed) throw new Error('HA_URL (frontend/.env.local or the environment) must be a valid http(s) origin URL without path, query, fragment, credentials, or port 0')
  if (!isPrivateHaHost(haParsed.hostname)) {
    // The dev server swaps the real token in for this origin, so it must stay on the LAN. The value is not printed.
    throw new Error('HA_URL (frontend/.env.local or the environment) must be a loopback, private-network or .local host')
  }
  const haOrigin = haParsed.origin
  const haUrl = haOrigin
  const haToken = (env.HA_TOKEN || '').trim()
  const writesEnabled = mode !== 'production'
  const haConfigured = writesEnabled && haToken !== ''

  // PLAYER_URL (env) overrides playerBaseUrl (settings); both are validated, neither has a fallback address.
  const playerUrl = await resolvePlayerUrl(env.PLAYER_URL, installation.playerBaseUrl)
  const devInstallation: InstallationSettings = { ...installation, playerBaseUrl: playerUrl }

  return {
    // haWriteGuard must stay first: it enforces T1-T10, G1-G9, the single HA config lane, and static 403s.
    plugins: [
      createHaWriteGuardPlugin({
        installation: devInstallation,
        haOrigin,
        haToken,
        backupDir: path.join(root, '.ha-backups'),
        exportDir: path.join(root, '.ha-exports'),
        writesDisabled: !writesEnabled,
      }),
      vue(),
      ...(playerUrl === '' ? [playerNotConfigured()] : []),
    ],
    // Non-secret only: the URL and whether a token exists. The token itself stays on the dev server.
    define: {
      __HA_DEV_URL__: JSON.stringify(haConfigured ? haUrl : ''),
      __HA_DEV_TOKEN_SET__: JSON.stringify(haConfigured),
      __HA_SESSION_MODE__: JSON.stringify(false),
      __HA_SESSION_BASE__: JSON.stringify(''),
      __DEMO_PAGES__: JSON.stringify(false),
      __INSTALLATION__: JSON.stringify(devInstallation),
      __DESIGNER_WRITES__: JSON.stringify(writesEnabled)
    },
    server: {
      port: 5173,
      // Vite's default is a wildcard CORS header, which would let any page in the browser read the proxies below.
      cors: false,
      fs: { deny: fsDeny },
      proxy: {
        '/api': apiProxy,
        // Read-only view of the playlist player's now-playing endpoints (GET/HEAD only, enforced by haWriteGuard).
        ...(playerUrl === '' ? {} : {
          '/player-api': {
            target: playerUrl,
            changeOrigin: true,
            rewrite: (p: string) => p.replace(/^\/player-api/, '/api'),
            bypass: (req: http.IncomingMessage) => (req.method === 'GET' || req.method === 'HEAD' ? undefined : false),
            configure: apiProxy.configure
          }
        }),
      }
    },
    build
  }
})
