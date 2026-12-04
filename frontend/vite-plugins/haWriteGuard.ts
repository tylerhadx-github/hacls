/**
 * Vite dev-server HA write guard, single FIFO config lane, jobs, and backup/restore/rollback manager
 * (ADR-007 sections S0, 1-8; ADR-008 sections 5.1, 5.3).
 *
 * Node-side only: imported by `vite.config.ts` under `apply: 'serve'` (never bundled into `wwwroot`)
 * and by Node fixture checks. All HA tokens and HA_URL values remain in Node memory only and are
 * never written to backups, logs, HTTP responses, or error messages.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Plugin, PreviewServer, ViteDevServer } from 'vite'
import {
  PATTERNS,
  SCRATCH_PREFIX,
  isPrivateHost as isPrivateHaHost,
  type InstallationSettings,
} from '../src/services/installationSettings'
import {
  computeShowWindow,
  evaluateWriteGuard,
  isRunningState,
  readSun,
  resolveZone,
  type GuardKind,
  type HaStateLike,
  type ShowWindow,
} from '../src/services/showWindow'
import {
  GraphUnavailableError,
  canonicalJson,
  computeShowPlan,
  discoverPerSongAutomations,
  extractChildScriptIds,
  hasForbiddenKeys,
  isPerSongAutomationConfig,
  isPlainObject,
  isPrefixId,
  isScratchId,
  isScratchScriptConfig,
  isShowScriptConfig,
  resolveShowExclusions,
  type DiscoveryResult,
  type ShowPlanResult,
} from '../src/services/haShowGraph'

/** Public sentinel sent by the browser in dev; swapped for HA_TOKEN only on loopback for HA_URL. */
export const DEV_TOKEN_SENTINEL = 'dev-env-token'

const UUID_LOWER = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const SHA256_OR_ABSENT = /^(?:[0-9a-f]{64}|absent)$/
const ENTITY_ID_STRICT = /^[a-z0-9_]+\.[a-z0-9_]+$/
const SINGLE_BACKUP_NAME =
  /^(\d{8}-\d{6})-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-(script|automation)-([A-Za-z0-9_-]{1,80})\.json$/
const BUNDLE_BACKUP_NAME =
  /^(\d{8}-\d{6})-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-song-delete-([a-z0-9_]{1,64})\.json$/
const SINGLE_BACKUP_ID =
  /^(\d{8}-\d{6})-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-(script|automation)-([A-Za-z0-9_-]{1,80})$/
const BUNDLE_BACKUP_ID =
  /^(\d{8}-\d{6})-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-song-delete-([a-z0-9_]{1,64})$/

const GUARDED_PREFIXES = ['/api', '/ha-api', '/player-api'] as const
const MAX_DEPLOY_BODY_BYTES = 2 * 1024 * 1024
const MAX_SMALL_BODY_BYTES = 100 * 1024
const MAX_BACKUP_FILE_BYTES = 5 * 1024 * 1024
const MAX_UPSTREAM_RESPONSE_BYTES = 8 * 1024 * 1024
const MAX_JOB_RESULT_BYTES = 2 * 1024 * 1024
const MAX_BUNDLE_ENTRIES = 40
const MAX_ROLLBACK_RECORDS = 5
const MAX_ROLLBACK_ENTRIES = 60
const MAX_FINISHED_JOBS = 10
const MAX_PLANS_CACHED = 2
const MAX_STATES_CACHE_ENTRIES = 16
const MAX_CLOSED_SUMMARIES = 50
const CLOSED_SUMMARY_TTL_MS = 10 * 60_000
const SNAPSHOT_SLIDING_MS = 300_000
const SNAPSHOT_MAX_MS = 2_400_000
const LANE_QUEUE_LIMIT = 8
const WINDOW_BUDGET_LIMIT = 6
const WINDOW_BUDGET_MS = 10 * 60_000
const RATE_ORDINARY_1M_LIMIT = 20
const RATE_ORDINARY_10M_LIMIT = 60
const RATE_DELETE_1M_LIMIT = 60
const RATE_RESTORE_1M_LIMIT = 60

// ---------------------------------------------------------------------------------------------
// Header & Path Helpers (S0 / T1-T10)
// ---------------------------------------------------------------------------------------------

export const isLoopbackAddress = (address: string | undefined): boolean =>
  address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'

export const parseHaUrl = (value: string | string[] | undefined): URL | null => {
  if (typeof value !== 'string') return null
  if (value === '' || value !== value.trim()) return null
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return null
  if (value.includes('\\') || value.includes('?') || value.includes('#') || value.includes('@') || value.includes(' ')) {
    return null
  }
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    if (url.username || url.password) return null
    if (url.port === '0') return null
    if (url.pathname !== '' && url.pathname !== '/') return null
    if (url.search !== '' || url.hash !== '') return null
    return url
  } catch {
    return null
  }
}

export const buildUpstreamUrl = (expectedOrigin: string, apiPath: string): URL => {
  if (!apiPath.startsWith('/api/') || apiPath.startsWith('//') || apiPath.includes('\\') || apiPath.includes('..')) {
    throw new LaneError(400, 'invalid-upstream-path', 'Invalid upstream API path')
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f?#\s]/.test(apiPath)) {
    throw new LaneError(400, 'invalid-upstream-path', 'Invalid upstream API path')
  }
  const base = parseHaUrl(expectedOrigin)
  if (!base || base.origin !== expectedOrigin) {
    throw new LaneError(400, 'invalid-upstream-origin', 'Invalid upstream origin')
  }
  const target = new URL(apiPath, base.origin)
  if (
    target.origin !== expectedOrigin ||
    target.protocol !== base.protocol ||
    target.host !== base.host ||
    target.pathname !== apiPath ||
    target.search !== '' ||
    target.hash !== ''
  ) {
    throw new LaneError(403, 'origin-mismatch', 'Upstream URL origin mismatch')
  }
  return target
}

export const resolveAuthorization = (
  authorization: string | undefined,
  targetOrigin: string,
  envOrigin: string,
  envToken: string,
  fromLoopback: boolean
): string | undefined => {
  if (authorization !== `Bearer ${DEV_TOKEN_SENTINEL}`) return authorization
  return envToken && fromLoopback && targetOrigin === envOrigin ? `Bearer ${envToken}` : undefined
}

export const isBrowserOnlyHeader = (name: string): boolean => {
  const lower = name.toLowerCase()
  return (
    lower === 'cookie' ||
    lower === 'origin' ||
    lower === 'referer' ||
    lower === 'x-ha-url' ||
    lower.startsWith('sec-fetch-') ||
    lower.startsWith('x-designer-')
  )
}

export const stripCorsHeaders = (headers: http.IncomingHttpHeaders): http.IncomingHttpHeaders => {
  const clean = { ...headers }
  for (const name of Object.keys(clean)) {
    if (name.toLowerCase().startsWith('access-control-')) delete clean[name]
  }
  return clean
}

export const stripProxyRequestBrowserHeaders = (
  proxy: { on: (event: 'proxyReq', handler: (proxyReq: http.ClientRequest) => void) => unknown }
) => {
  proxy.on('proxyReq', proxyReq => {
    for (const name of proxyReq.getHeaderNames()) {
      if (isBrowserOnlyHeader(name)) proxyReq.removeHeader(name)
    }
  })
}

export const stripProxyResponseCors = (
  proxy: { on: (event: 'proxyRes', handler: (proxyRes: http.IncomingMessage) => void) => unknown }
) => {
  proxy.on('proxyRes', proxyRes => {
    for (const name of Object.keys(proxyRes.headers)) {
      if (name.toLowerCase().startsWith('access-control-')) delete proxyRes.headers[name]
    }
  })
}

interface SingleHeaderResult {
  count: number
  value: string
}

const getSingleHeader = (req: IncomingMessage, lowerName: string): SingleHeaderResult => {
  if (Array.isArray(req.rawHeaders) && req.rawHeaders.length > 0) {
    let count = 0
    let found = ''
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      if (req.rawHeaders[i].toLowerCase() === lowerName) {
        count += 1
        found = req.rawHeaders[i + 1] ?? ''
      }
    }
    return { count, value: found }
  }
  const raw = req.headers[lowerName]
  if (raw === undefined) return { count: 0, value: '' }
  if (Array.isArray(raw)) return { count: raw.length, value: raw[0] ?? '' }
  return { count: 1, value: raw }
}

const sendJson = (
  res: ServerResponse,
  status: number,
  payload: Record<string, unknown>,
  headers: http.OutgoingHttpHeaders = {}
) => {
  if (res.destroyed) return
  if (res.headersSent) {
    res.end()
    return
  }
  const cleanHeaders: http.OutgoingHttpHeaders = {}
  for (const [k, v] of Object.entries(headers)) {
    if (!k.toLowerCase().startsWith('access-control-')) cleanHeaders[k] = v
  }
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    ...cleanHeaders,
  })
  res.end(JSON.stringify(payload))
}

const sendGuardError = (
  res: ServerResponse,
  status: number,
  error: string,
  extra: Record<string, unknown> = {},
  headers: http.OutgoingHttpHeaders = {}
) => sendJson(res, status, { error, ...extra }, headers)

const SENSITIVE_SEGMENT =
  /(?:^|[\\/])(?:installation\.local\.json|\.ha-backups|\.ha-exports|vite-plugins|\.env(?:\.[^\\/]*)?)[. ]*(?::[^\\/]*)?(?=[\\/]|$)/i

// Refuse Windows 8.3 short-name path segments (e.g. ENV~1.LOC, INSTAL~1.JSO, HA-BAC~1, HA-EXP~1, VITE-P~1).
const SHORT_NAME_SEGMENT = /(?:^|[\\/])[^\\/]*~\d[^\\/]*/

const isSensitiveFsPath = (rawFsPath: string): boolean => {
  if (SENSITIVE_SEGMENT.test(rawFsPath) || SHORT_NAME_SEGMENT.test(rawFsPath)) return true
  let fsPath = rawFsPath
  if (process.platform === 'win32') {
    fsPath = fsPath.replace(/^\/+([A-Za-z]:)/, '$1')
    // Refuse UNC paths and NTFS Alternate Data Streams
    if (/^(?:\/\/|\\\\)/.test(fsPath)) return true
    const afterDrive = /^[A-Za-z]:/.test(fsPath) ? fsPath.slice(2) : fsPath
    if (afterDrive.includes(':')) return true
  }
  const normalized = path.resolve(fsPath)
  if (SENSITIVE_SEGMENT.test(normalized) || SHORT_NAME_SEGMENT.test(normalized)) return true

  const nativeRealpath =
    process.platform === 'win32' && typeof fs.realpathSync.native === 'function'
      ? fs.realpathSync.native
      : fs.realpathSync

  let probe = normalized
  const tail: string[] = []
  while (true) {
    try {
      const real = nativeRealpath(probe)
      const fullReal = tail.length > 0 ? path.join(real, ...tail.reverse()) : real
      return SENSITIVE_SEGMENT.test(fullReal) || SHORT_NAME_SEGMENT.test(fullReal)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        const parent = path.dirname(probe)
        if (parent === probe) return false
        tail.push(path.basename(probe))
        probe = parent
        continue
      }
      // Fail closed on unexpected filesystem errors (EACCES, EINVAL, ELOOP, etc.)
      return true
    }
  }
}

export const isSensitivePath = (url: string): boolean => {
  const pathOnly = url.split('#')[0].split('?')[0]
  // Refuse double-encoded paths (%25) on static and /@fs/ requests
  if (/%25/i.test(pathOnly)) return true
  if (SENSITIVE_SEGMENT.test(pathOnly) || SHORT_NAME_SEGMENT.test(pathOnly)) return true
  let decoded: string
  try {
    decoded = decodeURIComponent(pathOnly)
  } catch {
    return true
  }
  if (SENSITIVE_SEGMENT.test(decoded) || SHORT_NAME_SEGMENT.test(decoded)) return true
  if (/^\/@fs\//i.test(decoded)) {
    return isSensitiveFsPath(decoded.slice('/@fs/'.length))
  }
  return false
}

export const hasUnsafeGeneralPath = (url: string): boolean => {
  const queryStart = url.indexOf('?')
  const pathOnly = queryStart === -1 ? url : url.slice(0, queryStart)
  if (url.includes('#') || url.includes('\\')) return true
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(url)) return true
  if (pathOnly.includes('..') || pathOnly.includes('//') || pathOnly.includes(' ')) return true
  return /%(2f|5c|2e|00)/i.test(pathOnly)
}

export const hasUnsafeHaPath = (url: string): boolean => {
  if (hasUnsafeGeneralPath(url)) return true
  // T8 extras on /ha-api: reject any %, ?, #, space, and trailing slash except exactly `/ha-api/`.
  if (url.includes('%') || url.includes('?') || url.includes('#') || url.includes(' ')) return true
  if (url.length > '/ha-api/'.length && url.endsWith('/')) return true
  return false
}

export const isAllowedFetchSite = (req: IncomingMessage, url: string): boolean => {
  const siteHdr = getSingleHeader(req, 'sec-fetch-site')
  if (siteHdr.count > 1) return false
  const site = siteHdr.count === 1 ? siteHdr.value : undefined
  if (site === undefined || site === 'same-origin' || site === 'none') return true
  const dest = getSingleHeader(req, 'sec-fetch-dest')
  const mode = getSingleHeader(req, 'sec-fetch-mode')
  if (mode.count !== 1 || mode.value !== 'navigate') return false
  if (dest.count !== 1 || !(dest.value === 'iframe' || dest.value === 'frame' || dest.value === 'document')) {
    return false
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return false
  const noFragment = url.split('#')[0]
  const queryStart = noFragment.indexOf('?')
  const pathname = queryStart === -1 ? noFragment : noFragment.slice(0, queryStart)
  const search = queryStart === -1 ? '' : noFragment.slice(queryStart)
  return pathname === '/' && search === '?view=preview3d'
}

export const allowedHostsFor = (server: ViteDevServer | PreviewServer): string[] => {
  const address = server.httpServer?.address()
  const fallback =
    'ws' in server ? server.config?.server?.port ?? 5173 : server.config?.preview?.port ?? 4173
  const port = address && typeof address === 'object' ? address.port : fallback
  return [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]
}

const isAllowedPeerAndHost = (req: IncomingMessage, hosts: string[]): boolean => {
  if (!isLoopbackAddress(req.socket?.remoteAddress)) return false
  const host = getSingleHeader(req, 'host')
  return host.count === 1 && hosts.includes(host.value.toLowerCase())
}

const checkOrigin = (req: IncomingMessage, hosts: string[], required: boolean): boolean => {
  const origin = getSingleHeader(req, 'origin')
  if (origin.count > 1) return false
  if (origin.count === 0) return !required
  return hosts.some(h => origin.value === `http://${h}`)
}

// ---------------------------------------------------------------------------------------------
// Backup file operations & verification (ADR-007 section 4.1)
// ---------------------------------------------------------------------------------------------

export type BackupOperation = 'script-deploy' | 'playlist-loop-update' | 'song-delete' | 'restore'

export interface BackupEntry {
  kind: 'script' | 'automation'
  id: string
  entityId?: string
  existed: boolean
  config: Record<string, unknown> | null
  sha256: string
  deleteOrder?: number
  automationState?: 'on' | 'off'
}

export interface BackupDocument {
  format: 'audioanalyzer.ha-backup'
  version: 2
  createdAt: string
  operation: BackupOperation
  opId: string
  songId?: string
  entries: BackupEntry[]
  integrity: string
}

export interface BackupSummary {
  backupId: string
  fileName: string
  timestamp: string
  opId: string
  kind: 'script' | 'automation' | 'song-delete'
  id: string
  songId?: string
}

export const sha256Hex = (utf8Text: string): string =>
  crypto.createHash('sha256').update(utf8Text, 'utf8').digest('hex')

const formatUtcTimestamp = (nowMs: number): string => {
  const d = new Date(nowMs)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`
}

const computeIntegrity = (doc: {
  format: 'audioanalyzer.ha-backup'
  version: 2
  operation: BackupOperation
  opId: string
  songId?: string
  entries: Array<{
    kind: 'script' | 'automation'
    id: string
    existed: boolean
    deleteOrder?: number
    config: Record<string, unknown> | null
  }>
}): string => {
  const payload = {
    format: doc.format,
    version: doc.version,
    operation: doc.operation,
    opId: doc.opId,
    ...(doc.songId !== undefined ? { songId: doc.songId } : {}),
    entries: doc.entries.map(e => ({
      kind: e.kind,
      id: e.id,
      existed: e.existed,
      ...(e.deleteOrder !== undefined ? { deleteOrder: e.deleteOrder } : {}),
      config: e.config,
    })),
  }
  return sha256Hex(canonicalJson(payload))
}

const parseBackupFilename = (
  fileName: string
):
  | { kind: 'single'; timestamp: string; opId: string; entryKind: 'script' | 'automation'; id: string }
  | { kind: 'bundle'; timestamp: string; opId: string; songId: string }
  | null => {
  const single = SINGLE_BACKUP_NAME.exec(fileName)
  if (single) {
    const entryKind = single[3] as 'script' | 'automation'
    const id = single[4]
    if (entryKind === 'script' && !PATTERNS.scriptObjectId.test(id)) return null
    if (entryKind === 'automation' && !PATTERNS.automationConfigId.test(id)) return null
    return { kind: 'single', timestamp: single[1], opId: single[2], entryKind, id }
  }
  const bundle = BUNDLE_BACKUP_NAME.exec(fileName)
  if (bundle) {
    return { kind: 'bundle', timestamp: bundle[1], opId: bundle[2], songId: bundle[3] }
  }
  return null
}

const isValidJsonSafe = (rawText: string): { ok: true; value: unknown } | { ok: false } => {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return { ok: false }
  }
  if (hasForbiddenKeys(parsed)) return { ok: false }
  return { ok: true, value: parsed }
}

const ensureRealDirectory = async (dirPath: string, createIfMissing: boolean): Promise<string> => {
  const resolved = path.resolve(dirPath)
  try {
    const stat = await fs.promises.lstat(resolved)
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error('backup directory is a symlink or not a directory')
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' && createIfMissing) {
      await fs.promises.mkdir(resolved, { recursive: true, mode: 0o700 })
      const created = await fs.promises.lstat(resolved)
      if (created.isSymbolicLink() || !created.isDirectory()) {
        throw new Error('backup directory could not be verified as a real directory')
      }
    } else {
      throw err
    }
  }
  return resolved
}

const validateBackupDocument = (
  parsed: unknown,
  fileMeta: NonNullable<ReturnType<typeof parseBackupFilename>>
): { ok: true; doc: BackupDocument } | { ok: false; reason: string } => {
  if (!isPlainObject(parsed)) return { ok: false, reason: 'backup root must be an object' }
  const allowedRoot = new Set([
    'format', 'version', 'createdAt', 'operation', 'opId', 'songId', 'entries', 'integrity',
  ])
  for (const k of Object.keys(parsed)) {
    if (!allowedRoot.has(k)) return { ok: false, reason: `unknown backup key "${k}"` }
  }
  if (parsed.format !== 'audioanalyzer.ha-backup' || parsed.version !== 2) {
    return { ok: false, reason: 'unsupported backup format or version' }
  }
  if (typeof parsed.createdAt !== 'string' || Number.isNaN(Date.parse(parsed.createdAt))) {
    return { ok: false, reason: 'invalid createdAt' }
  }
  if (
    parsed.operation !== 'script-deploy' &&
    parsed.operation !== 'playlist-loop-update' &&
    parsed.operation !== 'song-delete' &&
    parsed.operation !== 'restore'
  ) {
    return { ok: false, reason: 'invalid operation' }
  }
  if (typeof parsed.opId !== 'string' || !UUID_LOWER.test(parsed.opId) || parsed.opId !== fileMeta.opId) {
    return { ok: false, reason: 'backup opId mismatch' }
  }
  if (typeof parsed.integrity !== 'string' || !/^[0-9a-f]{64}$/.test(parsed.integrity)) {
    return { ok: false, reason: 'invalid integrity hash' }
  }
  if (!Array.isArray(parsed.entries) || parsed.entries.length === 0 || parsed.entries.length > 41) {
    return { ok: false, reason: 'invalid entries count' }
  }

  if (fileMeta.kind === 'single') {
    if (parsed.operation === 'song-delete') return { ok: false, reason: 'single file cannot have song-delete op' }
    if (parsed.songId !== undefined) return { ok: false, reason: 'unexpected songId on single backup' }
    if (parsed.entries.length !== 1) return { ok: false, reason: 'single backup must have exactly one entry' }
  } else {
    if (parsed.operation !== 'song-delete') return { ok: false, reason: 'bundle file must have song-delete op' }
    if (parsed.songId !== fileMeta.songId) return { ok: false, reason: 'bundle songId mismatch' }
    if (parsed.entries.length > MAX_BUNDLE_ENTRIES) {
      return { ok: false, reason: `bundle exceeds ${MAX_BUNDLE_ENTRIES} entries` }
    }
  }

  const allowedEntryKeys = new Set([
    'kind', 'id', 'entityId', 'existed', 'config', 'sha256', 'deleteOrder', 'automationState',
  ])
  const entries: BackupEntry[] = []
  let prevOrder = -1
  let seenAutomation = false
  const seenScriptIdsInBundle = new Set<string>()

  for (const rawEntry of parsed.entries) {
    if (!isPlainObject(rawEntry)) return { ok: false, reason: 'entry must be an object' }
    for (const k of Object.keys(rawEntry)) {
      if (!allowedEntryKeys.has(k)) return { ok: false, reason: `unknown entry key "${k}"` }
    }
    const kind = rawEntry.kind
    if (kind !== 'script' && kind !== 'automation') return { ok: false, reason: 'invalid entry kind' }
    const id = rawEntry.id
    if (typeof id !== 'string') return { ok: false, reason: 'invalid entry id' }
    if (kind === 'script' && !PATTERNS.scriptObjectId.test(id)) return { ok: false, reason: 'invalid script entry id' }
    if (kind === 'automation' && !PATTERNS.automationConfigId.test(id)) {
      return { ok: false, reason: 'invalid automation entry id' }
    }
    if (typeof rawEntry.existed !== 'boolean') return { ok: false, reason: 'existed must be boolean' }
    if (rawEntry.entityId !== undefined && (typeof rawEntry.entityId !== 'string' || !ENTITY_ID_STRICT.test(rawEntry.entityId))) {
      return { ok: false, reason: 'invalid entityId' }
    }
    if (rawEntry.automationState !== undefined && rawEntry.automationState !== 'on' && rawEntry.automationState !== 'off') {
      return { ok: false, reason: 'invalid automationState' }
    }
    if (typeof rawEntry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(rawEntry.sha256)) {
      return { ok: false, reason: 'invalid entry sha256' }
    }

    if (rawEntry.existed) {
      if (!isPlainObject(rawEntry.config)) return { ok: false, reason: 'existing entry must carry object config' }
      if (Buffer.byteLength(JSON.stringify(rawEntry.config), 'utf8') > 2 * 1024 * 1024) {
        return { ok: false, reason: 'entry config exceeds 2 MB' }
      }
    } else if (rawEntry.config !== null) {
      return { ok: false, reason: 'absent entry must have null config' }
    }

    const expectedSha = sha256Hex(canonicalJson(rawEntry.config))
    if (rawEntry.sha256 !== expectedSha) return { ok: false, reason: `sha256 mismatch for ${kind} ${id}` }

    if (fileMeta.kind === 'single') {
      if (kind !== fileMeta.entryKind || id !== fileMeta.id) {
        return { ok: false, reason: 'filename kind/id disagrees with JSON entry' }
      }
      if (rawEntry.deleteOrder !== undefined) return { ok: false, reason: 'unexpected deleteOrder on single backup' }
    } else {
      if (!rawEntry.existed) return { ok: false, reason: 'song-delete bundle entries must have existed:true' }
      if (typeof rawEntry.deleteOrder !== 'number' || !Number.isInteger(rawEntry.deleteOrder) || rawEntry.deleteOrder <= prevOrder) {
        return { ok: false, reason: 'bundle deleteOrder must be strictly ascending integers' }
      }
      prevOrder = rawEntry.deleteOrder
      if (kind === 'automation') {
        seenAutomation = true
      } else {
        if (seenAutomation) return { ok: false, reason: 'bundle scripts must precede automation' }
        // Coordinator must appear after any child scripts in this bundle (leaves-first).
        const refs = extractChildScriptIds((rawEntry.config as Record<string, unknown>).sequence)
        for (const ref of refs.scriptIds) {
          // If a later entry is the child, or if the ref is not yet deleted, wait: leaves-first means
          // children are deleted BEFORE coordinators, so a script referenced by this entry should already
          // have appeared earlier if it is in the bundle. We validate against the full bundle below.
          void ref
        }
        seenScriptIdsInBundle.add(id)
      }
    }

    entries.push({
      kind,
      id,
      ...(rawEntry.entityId !== undefined ? { entityId: rawEntry.entityId } : {}),
      existed: rawEntry.existed,
      config: rawEntry.config as Record<string, unknown> | null,
      sha256: rawEntry.sha256,
      ...(rawEntry.deleteOrder !== undefined ? { deleteOrder: rawEntry.deleteOrder } : {}),
      ...(rawEntry.automationState !== undefined ? { automationState: rawEntry.automationState } : {}),
    })
  }

  // Verify leaves-first ordering within song-delete bundle: no earlier script may be referenced by an even earlier script
  // Wait: leaves-first means child script appears BEFORE coordinator script, so a coordinator entry may only reference
  // bundle scripts that ALREADY appeared before it.
  if (fileMeta.kind === 'bundle') {
    const appeared = new Set<string>()
    for (const e of entries) {
      if (e.kind === 'script' && e.config) {
        const refs = extractChildScriptIds(e.config.sequence)
        for (const ref of refs.scriptIds) {
          if (seenScriptIdsInBundle.has(ref) && ref !== e.id && !appeared.has(ref)) {
            return { ok: false, reason: `bundle out of leaves-first order: ${e.id} precedes child ${ref}` }
          }
        }
        appeared.add(e.id)
      }
    }
  }

  const doc: BackupDocument = {
    format: 'audioanalyzer.ha-backup',
    version: 2,
    createdAt: parsed.createdAt as string,
    operation: parsed.operation as BackupOperation,
    opId: parsed.opId as string,
    ...(parsed.songId !== undefined ? { songId: parsed.songId as string } : {}),
    entries,
    integrity: parsed.integrity as string,
  }
  const recomputedIntegrity = computeIntegrity(doc)
  if (recomputedIntegrity !== doc.integrity) return { ok: false, reason: 'backup integrity hash mismatch' }
  return { ok: true, doc }
}

export const readVerifiedBackup = async (
  backupDir: string,
  fileName: string
): Promise<{ ok: true; doc: BackupDocument; backupId: string } | { ok: false; reason: string; notFound?: boolean }> => {
  const fileMeta = parseBackupFilename(fileName)
  if (!fileMeta) return { ok: false, reason: 'invalid backup filename' }

  let dirResolved: string
  try {
    dirResolved = await ensureRealDirectory(backupDir, false)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ok: false, reason: 'backup not found', notFound: true }
    }
    return { ok: false, reason: 'backup directory unsafe or unreadable' }
  }

  const fileResolved = path.resolve(dirResolved, fileName)
  if (!fileResolved.startsWith(dirResolved + path.sep)) {
    return { ok: false, reason: 'backup path escapes directory' }
  }

  let lstat: fs.Stats
  try {
    lstat = await fs.promises.lstat(fileResolved)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ok: false, reason: 'backup not found', notFound: true }
    }
    return { ok: false, reason: 'cannot inspect backup file' }
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    return { ok: false, reason: 'backup file is a symlink or not a regular file' }
  }

  const flags = fs.constants.O_RDONLY | ((fs.constants as unknown as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0)
  let handle: fs.promises.FileHandle | undefined
  try {
    handle = await fs.promises.open(fileResolved, flags)
    const fstat = await handle.stat()
    if (!fstat.isFile() || fstat.size > MAX_BACKUP_FILE_BYTES) {
      return { ok: false, reason: 'backup file invalid or exceeds 5 MB' }
    }
    const [realDir, realFile] = await Promise.all([
      fs.promises.realpath(dirResolved),
      fs.promises.realpath(fileResolved),
    ])
    const expectedReal = path.join(realDir, fileName)
    const same =
      process.platform === 'win32'
        ? realFile.toLowerCase() === expectedReal.toLowerCase()
        : realFile === expectedReal
    if (!same) return { ok: false, reason: 'backup file realpath mismatch (symlink or junction)' }

    const rawText = await handle.readFile({ encoding: 'utf8' })
    if (Buffer.byteLength(rawText, 'utf8') > MAX_BACKUP_FILE_BYTES) {
      return { ok: false, reason: 'backup exceeds 5 MB' }
    }
    const jsonRes = isValidJsonSafe(rawText)
    if (!jsonRes.ok) return { ok: false, reason: 'backup is not valid safe JSON' }

    const checked = validateBackupDocument(jsonRes.value, fileMeta)
    if (!checked.ok) return checked
    return { ok: true, doc: checked.doc, backupId: fileName.slice(0, -'.json'.length) }
  } catch {
    return { ok: false, reason: 'could not open or read backup safely' }
  } finally {
    await handle?.close().catch(() => {})
  }
}

export const writeVerifiedBackup = async (
  backupDir: string,
  nowMs: number,
  params: {
    operation: BackupOperation
    opId: string
    songId?: string
    entries: Array<{
      kind: 'script' | 'automation'
      id: string
      entityId?: string
      existed: boolean
      config: Record<string, unknown> | null
      deleteOrder?: number
      automationState?: 'on' | 'off'
    }>
  }
): Promise<{ backupId: string; fileName: string; doc: BackupDocument }> => {
  const dirResolved = await ensureRealDirectory(backupDir, true)
  const ts = formatUtcTimestamp(nowMs)
  const fileName =
    params.operation === 'song-delete'
      ? `${ts}-${params.opId}-song-delete-${params.songId}.json`
      : `${ts}-${params.opId}-${params.entries[0].kind}-${params.entries[0].id}.json`

  const fileMeta = parseBackupFilename(fileName)
  if (!fileMeta) throw new Error('generated invalid backup filename')

  const entries: BackupEntry[] = params.entries.map(e => ({
    kind: e.kind,
    id: e.id,
    ...(e.entityId !== undefined ? { entityId: e.entityId } : {}),
    existed: e.existed,
    config: e.config,
    sha256: sha256Hex(canonicalJson(e.config)),
    ...(e.deleteOrder !== undefined ? { deleteOrder: e.deleteOrder } : {}),
    ...(e.automationState !== undefined ? { automationState: e.automationState } : {}),
  }))

  const doc: BackupDocument = {
    format: 'audioanalyzer.ha-backup',
    version: 2,
    createdAt: new Date(nowMs).toISOString(),
    operation: params.operation,
    opId: params.opId,
    ...(params.songId !== undefined ? { songId: params.songId } : {}),
    entries,
    integrity: '',
  }
  doc.integrity = computeIntegrity(doc)

  const fileResolved = path.resolve(dirResolved, fileName)
  if (!fileResolved.startsWith(dirResolved + path.sep)) {
    throw new Error('backup path escapes directory')
  }

  const serialized = JSON.stringify(doc, null, 2)
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL
  let handle: fs.promises.FileHandle | undefined
  try {
    handle = await fs.promises.open(fileResolved, flags, 0o600)
    await handle.writeFile(serialized, 'utf8')
    await handle.sync()
  } finally {
    await handle?.close().catch(() => {})
  }

  const verified = await readVerifiedBackup(dirResolved, fileName)
  if (!verified.ok) {
    throw new Error(`backup read-back verification failed: ${verified.reason}`)
  }
  return { backupId: verified.backupId, fileName, doc: verified.doc }
}

const listBackupSummaries = async (backupDir: string): Promise<BackupSummary[]> => {
  let dirResolved: string
  try {
    dirResolved = await ensureRealDirectory(backupDir, false)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
  const names = await fs.promises.readdir(dirResolved)
  const items: BackupSummary[] = []
  for (const name of names) {
    const meta = parseBackupFilename(name)
    if (!meta) continue
    items.push({
      backupId: name.slice(0, -'.json'.length),
      fileName: name,
      timestamp: meta.timestamp,
      opId: meta.opId,
      kind: meta.kind === 'bundle' ? 'song-delete' : meta.entryKind,
      id: meta.kind === 'bundle' ? meta.songId : meta.id,
      ...(meta.kind === 'bundle' ? { songId: meta.songId } : {}),
    })
  }
  items.sort((a, b) => b.timestamp.localeCompare(a.timestamp) || b.backupId.localeCompare(a.backupId))
  return items.slice(0, 200)
}

// ---------------------------------------------------------------------------------------------
// Upstream HTTP client & Single FIFO Config Lane (ADR-007 section 2.2)
// ---------------------------------------------------------------------------------------------

class LaneError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfterSeconds?: number
  ) {
    super(message)
    this.name = 'LaneError'
  }
}

interface UpstreamResponse {
  status: number
  headers: http.IncomingHttpHeaders
  body: Buffer
}

const performHttpRequest = (
  target: URL,
  options: {
    expectedOrigin: string
    method: string
    headers: http.OutgoingHttpHeaders
    body?: Buffer
    timeoutMs: number
  }
): Promise<UpstreamResponse> =>
  new Promise((resolve, reject) => {
    if (target.origin !== options.expectedOrigin) {
      reject(new LaneError(403, 'origin-mismatch', 'Upstream target origin mismatch'))
      return
    }
    const client = target.protocol === 'https:' ? https : http
    let settled = false
    let timedOut = false
    const chunks: Buffer[] = []
    let totalBytes = 0

    const reqHeaders: http.OutgoingHttpHeaders = { ...options.headers, host: target.host }
    if (options.body !== undefined) {
      reqHeaders['content-length'] = String(options.body.length)
      if (!reqHeaders['content-type']) reqHeaders['content-type'] = 'application/json'
    } else {
      delete reqHeaders['content-length']
    }

    const upstreamReq = client.request(target, { method: options.method, headers: reqHeaders }, res => {
      res.on('data', (chunk: Buffer) => {
        totalBytes += chunk.length
        if (totalBytes > MAX_UPSTREAM_RESPONSE_BYTES) {
          if (!settled) {
            settled = true
            clearTimeout(timer)
            upstreamReq.destroy()
            reject(new Error('upstream response exceeded size limit'))
          }
          return
        }
        chunks.push(chunk)
      })
      res.on('error', () => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          reject(new Error('upstream response error'))
        }
      })
      res.on('close', () => {
        if (!settled && !res.complete) {
          settled = true
          clearTimeout(timer)
          reject(new LaneError(502, 'upstream-reset', 'Home Assistant closed the connection early'))
        }
      })
      res.on('end', () => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          resolve({
            status: res.statusCode ?? 502,
            headers: stripCorsHeaders(res.headers),
            body: Buffer.concat(chunks),
          })
        }
      })
    })

    const timer = setTimeout(() => {
      if (!settled) {
        timedOut = true
        settled = true
        upstreamReq.destroy()
        reject(new LaneError(503, 'upstream-timeout', 'Home Assistant config request timed out'))
      }
    }, options.timeoutMs)

    upstreamReq.on('error', () => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        reject(
          timedOut
            ? new LaneError(503, 'upstream-timeout', 'Home Assistant config request timed out')
            : new LaneError(502, 'upstream-error', 'Home Assistant did not answer')
        )
      }
    })

    if (options.body !== undefined) upstreamReq.write(options.body)
    upstreamReq.end()
  })

interface LaneTask {
  isScriptConfig: boolean
  timeoutMs: number
  expectedOrigin: string
  target: URL
  method: string
  headers: http.OutgoingHttpHeaders
  body?: Buffer
  signal?: AbortSignal
  /** When true (mutating writes), once transmitted to HA, resolve with HA's response even if client disconnected. */
  resolveAfterTransmit?: boolean
  checkWindowBudget?: () => Promise<void>
  resolve: (value: UpstreamResponse) => void
  reject: (err: unknown) => void
  onCancelWait?: () => void
}

class ConfigLane {
  private inFlight = false
  private readonly queue: LaneTask[] = []
  private consecutiveTimeouts = 0
  private cooldownUntil = 0
  private readonly scriptTimestamps: number[] = []

  constructor(
    private readonly now: () => number,
    private readonly cooldownBaseMs: number,
    private readonly cooldownMaxMs: number
  ) {}

  cooldownSecondsLeft(): number {
    return Math.max(0, Math.ceil((this.cooldownUntil - this.now()) / 1000))
  }

  countWindowScriptRequests(): number {
    const cutoff = this.now() - WINDOW_BUDGET_MS
    while (this.scriptTimestamps.length > 0 && this.scriptTimestamps[0] < cutoff) {
      this.scriptTimestamps.shift()
    }
    return this.scriptTimestamps.length
  }

  getStats() {
    return {
      inFlight: this.inFlight,
      queued: this.queue.length,
      cooldownSecondsLeft: this.cooldownSecondsLeft(),
      windowScriptCount: this.countWindowScriptRequests(),
    }
  }

  enqueue(task: Omit<LaneTask, 'resolve' | 'reject' | 'onCancelWait'>): Promise<UpstreamResponse> {
    const cooldownLeft = this.cooldownSecondsLeft()
    if (cooldownLeft > 0) {
      return Promise.reject(
        new LaneError(503, 'ha-busy', 'Home Assistant is busy; do not retry', cooldownLeft)
      )
    }
    if (task.signal?.aborted) {
      return Promise.reject(new LaneError(499, 'cancelled', 'operation cancelled'))
    }
    if (this.inFlight && this.queue.length >= LANE_QUEUE_LIMIT) {
      return Promise.reject(new LaneError(429, 'lane-full', 'Home Assistant config lane is full', 10))
    }

    return new Promise((resolve, reject) => {
      const entry: LaneTask = { ...task, resolve, reject }
      if (task.signal) {
        const onAbort = () => {
          const idx = this.queue.indexOf(entry)
          if (idx !== -1) {
            this.queue.splice(idx, 1)
            reject(new LaneError(499, 'cancelled', 'operation cancelled'))
          }
          // If already in-flight, NEVER abort the upstream request; caller rejection happens after upstream finishes.
        }
        entry.onCancelWait = onAbort
        task.signal.addEventListener('abort', onAbort, { once: true })
      }
      this.queue.push(entry)
      void this.drain()
    })
  }

  private async drain() {
    if (this.inFlight) return
    const next = this.queue.shift()
    if (!next) return

    if (next.onCancelWait && next.signal) {
      next.signal.removeEventListener('abort', next.onCancelWait)
    }
    if (next.signal?.aborted) {
      next.reject(new LaneError(499, 'cancelled', 'operation cancelled'))
      void this.drain()
      return
    }

    const cooldownLeft = this.cooldownSecondsLeft()
    if (cooldownLeft > 0) {
      next.reject(new LaneError(503, 'ha-busy', 'Home Assistant is busy; do not retry', cooldownLeft))
      void this.drain()
      return
    }

    this.inFlight = true
    let transmitted = false
    try {
      if (next.isScriptConfig && next.checkWindowBudget) {
        await next.checkWindowBudget()
      }
      if (next.signal?.aborted) {
        next.reject(new LaneError(499, 'cancelled', 'operation cancelled'))
        return
      }
      if (next.isScriptConfig) {
        this.countWindowScriptRequests()
        this.scriptTimestamps.push(this.now())
      }

      transmitted = true
      const res = await performHttpRequest(next.target, {
        expectedOrigin: next.expectedOrigin,
        method: next.method,
        headers: next.headers,
        body: next.body,
        timeoutMs: next.timeoutMs,
      })
      this.consecutiveTimeouts = 0
      if (next.signal?.aborted && !next.resolveAfterTransmit) {
        next.reject(new LaneError(499, 'cancelled', 'operation cancelled'))
      } else {
        next.resolve(res)
      }
    } catch (err) {
      if (err instanceof LaneError && err.code === 'upstream-timeout') {
        this.consecutiveTimeouts += 1
        const cooldownMs = Math.min(
          this.cooldownMaxMs,
          this.cooldownBaseMs * Math.pow(2, this.consecutiveTimeouts - 1)
        )
        this.cooldownUntil = this.now() + cooldownMs
        next.reject(
          new LaneError(503, 'ha-busy', 'Home Assistant is busy; do not retry', Math.ceil(cooldownMs / 1000))
        )
      } else if (next.signal?.aborted && !(transmitted && next.resolveAfterTransmit)) {
        next.reject(new LaneError(499, 'cancelled', 'operation cancelled'))
      } else {
        next.reject(err)
      }
    } finally {
      this.inFlight = false
      void this.drain()
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Runtime State, Scoped Validators & Guard Factory
// ---------------------------------------------------------------------------------------------

export interface ScopedValidators {
  validateLoopBody?: (
    body: unknown,
    preImage: unknown,
    settings: InstallationSettings
  ) => { ok: boolean; reason?: string }
  validateOffBody?: (
    body: unknown,
    preImage: unknown,
    settings: InstallationSettings
  ) => { ok: boolean; reason?: string }
  isLoopVocabulary?: (config: unknown, settings: InstallationSettings) => { ok: boolean; reason?: string }
  isOffVocabulary?: (config: unknown, settings: InstallationSettings) => { ok: boolean; reason?: string }
}

export interface HaGuardOptions {
  installation: InstallationSettings
  haOrigin: string
  haToken: string
  backupDir: string
  exportDir: string
  getAllowedHosts: () => string[]
  writesDisabled?: boolean
  now?: () => number
  scriptTimeoutMs?: number
  automationTimeoutMs?: number
  reloadTimeoutMs?: number
  fastReadTimeoutMs?: number
  cooldownBaseMs?: number
  cooldownMaxMs?: number
  writeLockWatchdogMs?: number
  pacingMs?: number
  planCapRequests?: number
  planCapMs?: number
  planTtlMs?: number
  discoveryTtlMs?: number
  jobRetentionMs?: number
  rollbackTtlMs?: number
  statesCacheTtlMs?: number
  scopedValidators?: ScopedValidators
  onLog?: (entry: Record<string, unknown>) => void
}

interface RollbackEntryRecord {
  kind: 'script' | 'automation'
  id: string
  backupId: string
  writtenSha256: string
  done: boolean
}

interface RollbackRecord {
  opId: string
  lastWriteAt: number
  entries: RollbackEntryRecord[]
  reloadedScripts: boolean
  reloadedAutomation: boolean
  readBackKeys: Set<string>
  pendingReloadScript?: boolean
  pendingReloadAuto?: boolean
}

interface JobRecord {
  jobId: string
  opId: string
  kind: 'plan' | 'delete-proof' | 'delete-bundle' | 'restore' | 'rollback'
  state: 'running' | 'done' | 'failed' | 'cancelled'
  done: number
  total: number
  currentId: string | null
  startedAt: number
  finishedAt?: number
  httpStatus?: number
  code?: string
  error?: string
  result?: unknown
  controller: AbortController
  holdsWriteLock: boolean
}

interface CachedPlan {
  jobId: string
  songKey: string
  createdAt: number
  plan: ShowPlanResult
}

interface ClosedOpSummary {
  opId: string
  closedAt: number
  entries: Array<{ kind: 'script' | 'automation'; id: string; deleted: boolean }>
}

interface ActiveDeleteSnapshot {
  opId: string
  songId: string
  startedAt: number
  lastSuccessAt: number
  entries: Array<{ kind: 'script' | 'automation'; id: string; sha256: string; deleted: boolean }>
}

const pruneWindow = (timestamps: number[], windowMs: number, nowMs: number) => {
  const cutoff = nowMs - windowMs
  while (timestamps.length > 0 && timestamps[0] < cutoff) timestamps.shift()
}

const delayMs = (ms: number, signal?: AbortSignal): Promise<void> =>
  ms <= 0
    ? Promise.resolve()
    : new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(new LaneError(499, 'cancelled', 'operation cancelled'))
          return
        }
        const t = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort)
          resolve()
        }, ms)
        const onAbort = () => {
          clearTimeout(t)
          reject(new LaneError(499, 'cancelled', 'operation cancelled'))
        }
        signal?.addEventListener('abort', onAbort, { once: true })
      })

const readRequestBody = (
  req: IncomingMessage,
  maxBytes: number
): Promise<{ ok: true; raw: Buffer; json?: unknown } | { ok: false; status: number; error: string }> =>
  new Promise(resolve => {
    const chunks: Buffer[] = []
    let size = 0
    let done = false

    const lenHdr = req.headers['content-length']
    if (typeof lenHdr === 'string' && Number.isFinite(Number(lenHdr)) && Number(lenHdr) > maxBytes) {
      done = true
      resolve({ ok: false, status: 413, error: 'Payload too large' })
      req.resume()
      return
    }

    req.on('data', (chunk: Buffer) => {
      if (done) return
      size += chunk.length
      if (size > maxBytes) {
        done = true
        resolve({ ok: false, status: 413, error: 'Payload too large' })
        req.resume()
        return
      }
      chunks.push(chunk)
    })
    req.on('error', () => {
      if (!done) {
        done = true
        resolve({ ok: false, status: 400, error: 'Invalid request body' })
      }
    })
    req.on('end', () => {
      if (done) return
      done = true
      resolve({ ok: true, raw: Buffer.concat(chunks) })
    })
  })

export const createHaGuardRuntime = (opts: HaGuardOptions) => {
  const now = opts.now ?? (() => Date.now())
  const scriptTimeoutMs = opts.scriptTimeoutMs ?? 90_000
  const automationTimeoutMs = opts.automationTimeoutMs ?? 30_000
  const reloadTimeoutMs = opts.reloadTimeoutMs ?? 120_000
  const fastReadTimeoutMs = opts.fastReadTimeoutMs ?? 10_000
  const cooldownBaseMs = opts.cooldownBaseMs ?? 300_000
  const cooldownMaxMs = opts.cooldownMaxMs ?? 1_200_000
  const writeLockWatchdogMs = opts.writeLockWatchdogMs ?? 300_000
  const pacingMs = opts.pacingMs ?? 250
  const planCapRequests = opts.planCapRequests ?? 80
  const planCapMs = opts.planCapMs ?? 600_000
  const planTtlMs = opts.planTtlMs ?? 1_800_000
  const discoveryTtlMs = opts.discoveryTtlMs ?? 600_000
  const jobRetentionMs = opts.jobRetentionMs ?? 3_600_000
  const rollbackTtlMs = opts.rollbackTtlMs ?? 3_600_000
  const statesCacheTtlMs = opts.statesCacheTtlMs ?? 5_000

  const lane = new ConfigLane(now, cooldownBaseMs, cooldownMaxMs)

  // Bounded proxy state (ADR-007 4.4)
  const ordinary1m: number[] = []
  const ordinary10m: number[] = []
  const delete1m: number[] = []
  const restore1m: number[] = []

  let writeLock: {
    controller: AbortController
    opId: string
    owner: 'http' | 'job'
    timer: ReturnType<typeof setTimeout> | null
  } | null = null
  const rollbackRecords = new Map<string, RollbackRecord>()
  const spentOpIds = new Map<string, number>() // opId -> timestamp
  const closedSummaries = new Map<string, ClosedOpSummary>()
  let activeDeleteSnapshot: ActiveDeleteSnapshot | null = null

  let discoveryCache: { createdAt: number; data: DiscoveryResult } | null = null
  const planCache = new Map<string, CachedPlan>() // keyed by jobId

  let activeJob: JobRecord | null = null
  const finishedJobs: JobRecord[] = []

  // Browser-facing GET /states cache + in-flight dedupe (never used by G7/G9)
  const statesInFlight = new Map<string, Promise<UpstreamResponse>>()
  const statesCache = new Map<string, { at: number; res: UpstreamResponse }>()

  const safeLog = (entry: Record<string, unknown>) => {
    opts.onLog?.(entry)
  }

  const invalidateStatesCache = () => {
    statesCache.clear()
  }

  const invalidateDiscoveryAndPlans = () => {
    discoveryCache = null
    planCache.clear()
    invalidateStatesCache()
  }

  const markOpSpent = (opId: string) => {
    const t = now()
    for (const [k, at] of spentOpIds) {
      if (t - at > CLOSED_SUMMARY_TTL_MS && !rollbackRecords.has(k)) spentOpIds.delete(k)
    }
    spentOpIds.set(opId, t)
    while (spentOpIds.size > 200) {
      const oldest = spentOpIds.keys().next().value
      if (oldest) spentOpIds.delete(oldest)
    }
  }

  const pruneClosedSummaries = () => {
    const t = now()
    for (const [k, v] of closedSummaries) {
      if (t - v.closedAt > CLOSED_SUMMARY_TTL_MS) closedSummaries.delete(k)
    }
    while (closedSummaries.size > MAX_CLOSED_SUMMARIES) {
      const oldest = closedSummaries.keys().next().value
      if (oldest) closedSummaries.delete(oldest)
    }
  }

  const pruneFinishedJobs = () => {
    const t = now()
    while (finishedJobs.length > 0 && (t - (finishedJobs[0].finishedAt ?? finishedJobs[0].startedAt) > jobRetentionMs || finishedJobs.length > MAX_FINISHED_JOBS)) {
      finishedJobs.shift()
    }
  }

  const prunePlanCache = () => {
    const t = now()
    for (const [k, p] of planCache) {
      if (t - p.createdAt > planTtlMs) planCache.delete(k)
    }
    while (planCache.size > MAX_PLANS_CACHED) {
      const oldest = planCache.keys().next().value
      if (oldest) planCache.delete(oldest)
    }
  }

  const getValidRollbackRecord = (opId: string): RollbackRecord | null => {
    const rec = rollbackRecords.get(opId)
    if (!rec) return null
    if (now() - rec.lastWriteAt > rollbackTtlMs) {
      rollbackRecords.delete(opId)
      return null
    }
    return rec
  }

  const tryClearRollbackAfterReadback = (states: HaStateLike[]) => {
    const presentIds = new Set(states.map(s => s.entity_id))
    for (const [opId, rec] of rollbackRecords) {
      const hasScript = rec.entries.some(e => e.kind === 'script')
      const hasAuto = rec.entries.some(e => e.kind === 'automation')
      if ((hasScript && !rec.reloadedScripts) || (hasAuto && !rec.reloadedAutomation)) continue
      for (const e of rec.entries) {
        if (e.kind === 'script' && presentIds.has(`script.${e.id}`)) {
          rec.readBackKeys.add(`script:${e.id}`)
        }
        if (e.kind === 'automation') {
          const autoMatch = states.some(
            s => s.entity_id.startsWith('automation.') && String(s.attributes?.id ?? '') === e.id
          )
          if (autoMatch) rec.readBackKeys.add(`automation:${e.id}`)
        }
      }
      if (rec.entries.every(e => rec.readBackKeys.has(`${e.kind}:${e.id}`))) {
        rollbackRecords.delete(opId)
        markOpSpent(opId)
      }
    }
  }

  const acquireWriteLock = (opId: string, owner: 'http' | 'job' = 'http'): AbortController | null => {
    if (writeLock) return null
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | null = null
    if (owner === 'http') {
      timer = setTimeout(() => {
        controller.abort()
        // For single HTTP writes only: if a non-config call hung forever, clear lock only when nothing is in-flight.
        if (writeLock?.controller === controller && writeLock.owner === 'http' && !lane.getStats().inFlight) {
          writeLock = null
        }
      }, writeLockWatchdogMs)
    }
    writeLock = { controller, opId, owner, timer }
    return controller
  }

  /**
   * Reset per-step watchdog for a multi-entry restore/rollback job.
   * Never clears writeLock from the watchdog while a job owns it; the job releases writeLock only in finally.
   */
  const resetJobStepWatchdog = (controller: AbortController) => {
    if (!writeLock || writeLock.controller !== controller || writeLock.owner !== 'job') return
    if (writeLock.timer) clearTimeout(writeLock.timer)
    writeLock.timer = setTimeout(() => {
      controller.abort()
    }, writeLockWatchdogMs)
  }

  const releaseWriteLock = (controller: AbortController) => {
    if (writeLock?.controller === controller) {
      if (writeLock.timer) clearTimeout(writeLock.timer)
      writeLock = null
    }
  }

  /** Guard-internal auth header: injects real HA_TOKEN ONLY when final target.origin === opts.haOrigin. */
  const internalHaAuthHeader = (target: URL): http.OutgoingHttpHeaders => {
    if (target.origin !== opts.haOrigin) {
      throw new LaneError(403, 'origin-mismatch', 'Internal HA call cannot target a foreign origin')
    }
    const auth = resolveAuthorization(`Bearer ${DEV_TOKEN_SENTINEL}`, target.origin, opts.haOrigin, opts.haToken, true)
    return auth ? { authorization: auth, accept: 'application/json' } : { accept: 'application/json' }
  }

  /** Pass-through GET auth header: resolves caller Authorization (never injects HA_TOKEN for unauthenticated calls). */
  const passthroughAuthHeaders = (
    callerAuth: string | undefined,
    target: URL,
    fromLoopback: boolean
  ): { headers: http.OutgoingHttpHeaders; resolvedAuth: string | undefined } => {
    const resolvedAuth = resolveAuthorization(callerAuth, target.origin, opts.haOrigin, opts.haToken, fromLoopback)
    if (opts.haToken !== '' && resolvedAuth === `Bearer ${opts.haToken}` && target.origin !== opts.haOrigin) {
      throw new LaneError(403, 'origin-mismatch', 'Refusing to send configured HA token to another origin')
    }
    return {
      headers: resolvedAuth ? { authorization: resolvedAuth, accept: 'application/json' } : { accept: 'application/json' },
      resolvedAuth,
    }
  }

  const closeActiveDeleteSnapshot = () => {
    if (!activeDeleteSnapshot) return
    const snap = activeDeleteSnapshot
    activeDeleteSnapshot = null
    pruneClosedSummaries()
    closedSummaries.set(snap.opId, {
      opId: snap.opId,
      closedAt: now(),
      entries: snap.entries.map(e => ({ kind: e.kind, id: e.id, deleted: e.deleted })),
    })
    markOpSpent(snap.opId)
  }

  const pruneStatesCache = () => {
    const t = now()
    for (const [k, entry] of statesCache) {
      if (t - entry.at > statesCacheTtlMs) statesCache.delete(k)
    }
    while (statesCache.size >= MAX_STATES_CACHE_ENTRIES) {
      const oldest = statesCache.keys().next().value
      if (oldest) statesCache.delete(oldest)
      else break
    }
  }

  const fetchUncachedStatesAndConfig = async (): Promise<{
    states: HaStateLike[]
    haConfig: Record<string, unknown>
  }> => {
    const statesUrl = buildUpstreamUrl(opts.haOrigin, '/api/states')
    const configUrl = buildUpstreamUrl(opts.haOrigin, '/api/config')
    const [statesRes, configRes] = await Promise.all([
      performHttpRequest(statesUrl, {
        expectedOrigin: opts.haOrigin,
        method: 'GET',
        headers: internalHaAuthHeader(statesUrl),
        timeoutMs: fastReadTimeoutMs,
      }),
      performHttpRequest(configUrl, {
        expectedOrigin: opts.haOrigin,
        method: 'GET',
        headers: internalHaAuthHeader(configUrl),
        timeoutMs: fastReadTimeoutMs,
      }),
    ])
    if (statesRes.status !== 200) {
      throw new LaneError(503, 'ha-unreachable', `Home Assistant /states returned ${statesRes.status}`)
    }
    if (configRes.status !== 200) {
      throw new LaneError(503, 'ha-unreachable', `Home Assistant /config returned ${configRes.status}`)
    }
    const statesJson = isValidJsonSafe(statesRes.body.toString('utf8'))
    const configJson = isValidJsonSafe(configRes.body.toString('utf8'))
    if (!statesJson.ok || !Array.isArray(statesJson.value)) {
      throw new LaneError(503, 'ha-unreachable', 'Home Assistant /states returned invalid JSON')
    }
    if (!configJson.ok || !isPlainObject(configJson.value)) {
      throw new LaneError(503, 'ha-unreachable', 'Home Assistant /config returned invalid JSON')
    }
    return { states: statesJson.value as HaStateLike[], haConfig: configJson.value }
  }

  const evaluateWindowNow = async () => {
    const { states, haConfig } = await fetchUncachedStatesAndConfig()
    const exclusions = resolveShowExclusions(states, opts.installation)
    const haTz = typeof haConfig.time_zone === 'string' ? haConfig.time_zone : null
    const zone = resolveZone(opts.installation, haTz)
    const sun = readSun(states)
    const showWindow: ShowWindow = computeShowWindow(opts.installation, {
      now: now(),
      zone: zone.zone,
      sunNextSetting: sun.nextSetting,
    })
    return { states, haConfig, exclusions, zone, showWindow }
  }

  const ensureWindowBudgetAllowsScriptRequest = async () => {
    // Check live window; fail closed if HA unreachable or zone unknown.
    const { showWindow } = await evaluateWindowNow()
    if (showWindow.status === 'unknown' && !showWindow.startKnown && showWindow.endMs === undefined) {
      throw new LaneError(409, 'zone-unknown', 'the show window is unknown (time zone not resolved)')
    }
    const inWindow = showWindow.guardActive === true || showWindow.unknownStartBeforeEnd
    if (inWindow && lane.countWindowScriptRequests() >= WINDOW_BUDGET_LIMIT) {
      throw new LaneError(409, 'window-budget', 'show-window script-config budget (6 per 10 min) exceeded')
    }
  }

  const laneGetConfig = async (
    kind: 'script' | 'automation',
    id: string,
    signal?: AbortSignal,
    overrideHeaders?: http.OutgoingHttpHeaders
  ): Promise<{ status: number; config?: Record<string, unknown>; rawBody: Buffer; headers: http.IncomingHttpHeaders }> => {
    const target = buildUpstreamUrl(opts.haOrigin, `/api/config/${kind}/config/${id}`)
    const res = await lane.enqueue({
      isScriptConfig: kind === 'script',
      timeoutMs: kind === 'script' ? scriptTimeoutMs : automationTimeoutMs,
      expectedOrigin: opts.haOrigin,
      target,
      method: 'GET',
      headers: overrideHeaders ?? internalHaAuthHeader(target),
      signal,
      checkWindowBudget: kind === 'script' ? () => ensureWindowBudgetAllowsScriptRequest() : undefined,
    })
    if (res.status === 404) return { status: 404, rawBody: res.body, headers: res.headers }
    if (res.status === 200) {
      const parsed = isValidJsonSafe(res.body.toString('utf8'))
      if (!parsed.ok || !isPlainObject(parsed.value)) {
        throw new LaneError(502, 'upstream-invalid-json', `HA returned invalid JSON for ${kind} ${id}`)
      }
      return { status: 200, config: parsed.value, rawBody: res.body, headers: res.headers }
    }
    return { status: res.status, rawBody: res.body, headers: res.headers }
  }

  const laneWriteConfig = async (
    kind: 'script' | 'automation',
    id: string,
    method: 'POST' | 'DELETE',
    bodyObj: unknown | undefined,
    signal?: AbortSignal
  ): Promise<UpstreamResponse> => {
    const target = buildUpstreamUrl(opts.haOrigin, `/api/config/${kind}/config/${id}`)
    const bodyBuf = bodyObj !== undefined ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : undefined
    return lane.enqueue({
      isScriptConfig: kind === 'script',
      timeoutMs: kind === 'script' ? scriptTimeoutMs : automationTimeoutMs,
      expectedOrigin: opts.haOrigin,
      target,
      method,
      headers: internalHaAuthHeader(target),
      body: bodyBuf,
      signal,
      resolveAfterTransmit: true,
      checkWindowBudget: kind === 'script' ? () => ensureWindowBudgetAllowsScriptRequest() : undefined,
    })
  }

  const callReload = async (kind: 'script' | 'automation', signal?: AbortSignal): Promise<UpstreamResponse> => {
    if (signal?.aborted) throw new LaneError(499, 'cancelled', 'operation cancelled')
    const target = buildUpstreamUrl(opts.haOrigin, `/api/services/${kind}/reload`)
    return performHttpRequest(target, {
      expectedOrigin: opts.haOrigin,
      method: 'POST',
      headers: internalHaAuthHeader(target),
      body: Buffer.from('{}', 'utf8'),
      timeoutMs: reloadTimeoutMs,
    })
  }

  const getCachedDiscovery = async (
    signal: AbortSignal,
    onProgress?: (done: number, total: number, currentId?: string) => void
  ): Promise<DiscoveryResult> => {
    const t = now()
    if (discoveryCache && t - discoveryCache.createdAt <= discoveryTtlMs) {
      return discoveryCache.data
    }
    const result = await discoverPerSongAutomations(opts.installation, {
      readStates: async () => (await fetchUncachedStatesAndConfig()).states,
      readAutomationConfig: async id => {
        const res = await laneGetConfig('automation', id, signal)
        return { status: res.status, config: res.config }
      },
      hashCanonical: sha256Hex,
      onProgress,
      shouldCancel: () => signal.aborted,
    })
    discoveryCache = { createdAt: now(), data: result }
    return result
  }

  const findRunningShowScripts = (
    states: readonly HaStateLike[],
    extraIds: readonly string[] = []
  ): string[] => {
    const extraSet = new Set(extraIds)
    const runners: string[] = []
    for (const s of states) {
      if (!s.entity_id.startsWith('script.')) continue
      if (!isRunningState(s)) continue
      const objId = s.entity_id.slice('script.'.length)
      if (
        extraSet.has(objId) ||
        isPrefixId(objId, opts.installation.scriptPrefix) ||
        isScratchId(objId)
      ) {
        runners.push(s.entity_id)
      }
    }
    return runners
  }

  const findPlanByJobId = (jobId: string): CachedPlan | null => {
    prunePlanCache()
    return planCache.get(jobId) ?? null
  }

  const finishJob = (job: JobRecord) => {
    job.finishedAt = now()
    if (activeJob === job) activeJob = null
    finishedJobs.push(job)
    pruneFinishedJobs()
  }

  const startPlanJob = (opId: string, songKey: string): JobRecord => {
    const job: JobRecord = {
      jobId: crypto.randomUUID(),
      opId,
      kind: 'plan',
      state: 'running',
      done: 0,
      total: 1,
      currentId: null,
      startedAt: now(),
      controller: new AbortController(),
      holdsWriteLock: false,
    }
    activeJob = job

    void (async () => {
      let requests = 0
      const checkCaps = () => {
        if (job.controller.signal.aborted) throw new LaneError(499, 'cancelled', 'cancelled')
        if (requests >= planCapRequests) {
          throw new GraphUnavailableError(`plan exceeded ${planCapRequests} config requests`, 'cap-exceeded')
        }
        if (now() - job.startedAt > planCapMs) {
          throw new GraphUnavailableError(`plan exceeded ${Math.round(planCapMs / 1000)} s cap`, 'cap-exceeded')
        }
      }

      try {
        const discovery = await getCachedDiscovery(job.controller.signal, (d, tot, cid) => {
          job.done = d
          job.total = Math.max(tot, 1)
          job.currentId = cid ?? null
        })
        requests += discovery.requestsMade
        checkCaps()

        const plan = await computeShowPlan(songKey, discovery, {
          scriptPrefix: opts.installation.scriptPrefix,
          readScriptConfig: async id => {
            checkCaps()
            requests += 1
            const res = await laneGetConfig('script', id, job.controller.signal)
            return { status: res.status, config: res.config }
          },
          hashCanonical: sha256Hex,
          onProgress: (d, tot, cid) => {
            job.done = d
            job.total = Math.max(tot, 1)
            job.currentId = cid ?? null
          },
          shouldCancel: () => {
            checkCaps()
            return job.controller.signal.aborted
          },
        })

        const resultBytes = Buffer.byteLength(JSON.stringify(plan), 'utf8')
        if (resultBytes > MAX_JOB_RESULT_BYTES) {
          throw new GraphUnavailableError('plan result exceeded 2 MB cap', 'result-too-large')
        }

        prunePlanCache()
        planCache.set(job.jobId, {
          jobId: job.jobId,
          songKey,
          createdAt: now(),
          plan,
        })
        job.done = job.total
        job.currentId = null
        job.result = plan
        job.state = 'done'
      } catch (err) {
        if (job.controller.signal.aborted || (err instanceof LaneError && err.code === 'cancelled')) {
          job.state = 'cancelled'
          job.httpStatus = 499
          job.code = 'cancelled'
          job.error = 'job cancelled'
        } else if (err instanceof LaneError) {
          job.state = 'failed'
          job.httpStatus = err.status
          job.code = err.code
          job.error = err.message
        } else if (err instanceof GraphUnavailableError) {
          job.state = 'failed'
          job.httpStatus = 503
          job.code = 'graph-unavailable'
          job.error = err.message
        } else {
          job.state = 'failed'
          job.httpStatus = 503
          job.code = 'graph-unavailable'
          job.error = 'plan failed'
        }
        safeLog({ event: 'job-end', jobId: job.jobId, kind: job.kind, opId: job.opId, state: job.state, code: job.code })
      } finally {
        finishJob(job)
      }
    })()

    return job
  }

  const loopConfigContainsSong = (loopConfig: Record<string, unknown>, songId: string): boolean => {
    const tokenRe = new RegExp(`(?:^|[^a-z0-9_])${songId}(?:$|[^a-z0-9_])`)
    const inspectPlaylistItems = (list: unknown): boolean => {
      if (!Array.isArray(list)) return false
      for (const item of list) {
        if (typeof item === 'string' && item === songId) return true
        if (isPlainObject(item)) {
          for (const key of ['song', 'id', 'songId', 'song_id', 'payload', 'key']) {
            if (item[key] === songId) return true
          }
        }
      }
      return false
    }

    const walk = (node: unknown, depth: number, insideVariables: boolean): boolean => {
      if (depth > 16 || node === null || node === undefined) return false
      if (typeof node === 'string') {
        return insideVariables ? tokenRe.test(node) : false
      }
      if (Array.isArray(node)) {
        return node.some(item => walk(item, depth + 1, insideVariables))
      }
      if (!isPlainObject(node)) return false
      for (const [k, v] of Object.entries(node)) {
        if (depth === 0 && k === 'id') continue
        if (k === 'playlist' || k === 'songs') {
          if (inspectPlaylistItems(v)) return true
          if (typeof v === 'string' && tokenRe.test(v)) return true
        }
        if ((k === 'payload' || k === 'song' || k === 'song_id' || k === 'songId') && typeof v === 'string') {
          if (v === songId || tokenRe.test(v)) return true
        }
        if (walk(v, depth + 1, insideVariables || k === 'variables')) return true
      }
      return false
    }
    return walk(loopConfig, 0, false)
  }

  const assertRestoreGuardAllows = async (
    extraScriptIds: readonly string[],
    signal?: AbortSignal
  ) => {
    if (signal?.aborted) throw new LaneError(499, 'cancelled', 'operation cancelled')
    const winEval = await evaluateWindowNow()
    const runningScripts = findRunningShowScripts(winEval.states, extraScriptIds)
    const guard = evaluateWriteGuard({
      kind: 'restore',
      window: winEval.showWindow,
      haReachable: true,
      loop: {
        resolved: winEval.exclusions.loop.resolved,
        running: winEval.exclusions.loop.resolved ? winEval.exclusions.loop.running : false,
      },
      runningScripts,
    })
    if (guard.outcome !== 'allow') {
      const first = guard.reasons[0]
      throw new LaneError(409, first.code, first.message)
    }
    return winEval
  }

  const checkBackupEntryR3 = (
    entry: BackupEntry,
    operation: BackupOperation,
    resolvedIds?: { loopId?: string; offId?: string }
  ): { ok: boolean; reason?: string } => {
    if (!entry.existed || !entry.config) return { ok: false, reason: 'entry has existed:false' }
    if (entry.kind === 'script') {
      return isScratchId(entry.id)
        ? isScratchScriptConfig(entry.config, { allowLegacy: true })
        : isShowScriptConfig(entry.config, { allowLegacy: true })
    }
    if (operation === 'playlist-loop-update') {
      const loopId = resolvedIds?.loopId ?? opts.installation.playlistLoop.id
      const offId = resolvedIds?.offId ?? opts.installation.offAutomation?.id ?? ''
      if (loopId !== '' && entry.id === loopId) {
        const vLoop = opts.scopedValidators?.isLoopVocabulary
        if (!vLoop) return { ok: false, reason: 'loop restore vocabulary not enabled in Slice 2A' }
        const asLoop = vLoop(entry.config, opts.installation)
        return asLoop.ok ? { ok: true } : { ok: false, reason: asLoop.reason ?? 'outside loop vocabulary' }
      }
      if (offId !== '' && entry.id === offId) {
        const vOff = opts.scopedValidators?.isOffVocabulary
        if (!vOff) return { ok: false, reason: 'off restore vocabulary not enabled in Slice 2A' }
        const asOff = vOff(entry.config, opts.installation)
        return asOff.ok ? { ok: true } : { ok: false, reason: asOff.reason ?? 'outside off vocabulary' }
      }
      return { ok: false, reason: 'playlist-loop-update entry id does not match resolved loopId or offId' }
    }
    return isPerSongAutomationConfig(entry.config, opts.installation.mqtt.playTopic, {
      allowLegacy: true,
      requireScratch: isScratchId(entry.id),
    })
  }

  const startRestoreJob = (
    restoreOpId: string,
    backup: BackupDocument,
    mode: 'recreate' | 'overwrite',
    expectSha256: string | undefined,
    exclusions: ReturnType<typeof resolveShowExclusions>,
    lockController: AbortController
  ): JobRecord => {
    const job: JobRecord = {
      jobId: crypto.randomUUID(),
      opId: restoreOpId,
      kind: 'restore',
      state: 'running',
      done: 0,
      total: backup.entries.length,
      currentId: null,
      startedAt: now(),
      controller: lockController,
      holdsWriteLock: true,
    }
    activeJob = job

    void (async () => {
      const outcomes: Array<{ kind: string; id: string; status: string; reason?: string; backupId?: string }> = []
      const backupScriptIds = backup.entries.filter(e => e.kind === 'script').map(e => e.id)
      let wroteScript = false
      let wroteAuto = false

      try {
        for (let i = 0; i < backup.entries.length; i++) {
          if (job.controller.signal.aborted) throw new LaneError(499, 'cancelled', 'operation cancelled')
          resetJobStepWatchdog(lockController)
          const entry = backup.entries[i]
          job.currentId = `${entry.kind}.${entry.id}`

          const liveRes = await laneGetConfig(entry.kind, entry.id, job.controller.signal)
          if (liveRes.status !== 200 && liveRes.status !== 404) {
            throw new LaneError(503, 'ha-unreachable', `HA returned ${liveRes.status} for ${entry.kind} ${entry.id}`)
          }
          const liveExists = liveRes.status === 200 && liveRes.config !== undefined
          const liveSha = liveExists ? sha256Hex(canonicalJson(liveRes.config)) : 'absent'

          if (expectSha256 !== undefined && backup.entries.length === 1 && liveSha !== expectSha256) {
            outcomes.push({ kind: entry.kind, id: entry.id, status: 'conflict', reason: 'stale pre-image hash (S4)' })
            job.state = 'failed'
            job.httpStatus = 409
            job.code = 'conflict'
            job.error = 'current object changed since diff'
            job.result = { entries: outcomes }
            return
          }

          if (mode === 'recreate') {
            // R1: create-only
            if (liveExists) {
              if (liveSha === entry.sha256) {
                outcomes.push({ kind: entry.kind, id: entry.id, status: 'already-restored' })
                job.done = i + 1
                continue
              }
              outcomes.push({ kind: entry.kind, id: entry.id, status: 'conflict', reason: 'different object already exists' })
              job.state = 'failed'
              job.httpStatus = 409
              job.code = 'conflict'
              job.error = `cannot recreate ${entry.kind}.${entry.id}: a different object already exists`
              job.result = { entries: outcomes }
              return
            }
          } else {
            // R2 preconditions on live object
            if (entry.kind === 'automation') {
              const loopId = exclusions.loop.resolved ? exclusions.loop.configId : ''
              const offId = exclusions.off.configured && exclusions.off.resolved ? exclusions.off.configId : ''
              if (backup.operation === 'playlist-loop-update') {
                if (entry.id !== loopId && entry.id !== offId) {
                  outcomes.push({ kind: entry.kind, id: entry.id, status: 'refused', reason: 'id is not the resolved loop or off automation' })
                  job.state = 'failed'
                  job.httpStatus = 409
                  job.code = 'precondition-failed'
                  job.error = 'loop/off target mismatch'
                  job.result = { entries: outcomes }
                  return
                }
              } else {
                if (entry.id === loopId || entry.id === offId) {
                  outcomes.push({ kind: entry.kind, id: entry.id, status: 'refused', reason: 'cannot overwrite resolved loop or off automation' })
                  job.state = 'failed'
                  job.httpStatus = 409
                  job.code = 'precondition-failed'
                  job.error = 'cannot overwrite loop/off from deploy backup'
                  job.result = { entries: outcomes }
                  return
                }
                if (liveExists) {
                  const perSong = isPerSongAutomationConfig(liveRes.config, opts.installation.mqtt.playTopic, {
                    allowLegacy: true,
                    requireScratch: isScratchId(entry.id),
                  })
                  if (!perSong.ok) {
                    outcomes.push({ kind: entry.kind, id: entry.id, status: 'refused', reason: `existing automation is not a per-song shape: ${perSong.reason}` })
                    job.state = 'failed'
                    job.httpStatus = 409
                    job.code = 'precondition-failed'
                    job.error = 'existing automation is not a per-song automation'
                    job.result = { entries: outcomes }
                    return
                  }
                } else if (!isScratchId(entry.id) && !isPrefixId(entry.id, opts.installation.scriptPrefix)) {
                  outcomes.push({ kind: entry.kind, id: entry.id, status: 'refused', reason: 'absent non-prefix automation requires recreate restore' })
                  job.state = 'failed'
                  job.httpStatus = 409
                  job.code = 'precondition-failed'
                  job.error = 'absent non-prefix automation'
                  job.result = { entries: outcomes }
                  return
                }
              }
            } else {
              // R2 precondition 3: script target
              if (liveExists) {
                const liveCheck = isScratchId(entry.id)
                  ? isScratchScriptConfig(liveRes.config, { allowLegacy: true })
                  : isShowScriptConfig(liveRes.config, { allowLegacy: true })
                if (!liveCheck.ok) {
                  outcomes.push({ kind: entry.kind, id: entry.id, status: 'refused', reason: `existing script fails show-script check: ${liveCheck.reason}` })
                  job.state = 'failed'
                  job.httpStatus = 409
                  job.code = 'precondition-failed'
                  job.error = liveCheck.reason
                  job.result = { entries: outcomes }
                  return
                }
              } else if (!isScratchId(entry.id) && !isPrefixId(entry.id, opts.installation.scriptPrefix)) {
                outcomes.push({ kind: entry.kind, id: entry.id, status: 'refused', reason: 'absent non-prefix script cannot be overwritten' })
                job.state = 'failed'
                job.httpStatus = 409
                job.code = 'precondition-failed'
                job.error = 'absent non-prefix script'
                job.result = { entries: outcomes }
                return
              }
            }

            // Write pre-restore single-object backup with restore's own opId & operation: "restore"
            const preBackup = await writeVerifiedBackup(opts.backupDir, now(), {
              operation: 'restore',
              opId: restoreOpId,
              entries: [
                {
                  kind: entry.kind,
                  id: entry.id,
                  entityId: entry.entityId,
                  existed: liveExists,
                  config: liveExists ? (liveRes.config as Record<string, unknown>) : null,
                },
              ],
            })
            outcomes.push({ kind: entry.kind, id: entry.id, status: 'backed-up', backupId: preBackup.backupId })
            // Replace placeholder item below when write completes
            outcomes.pop()
            ;(entry as unknown as { _preBackupId?: string })._preBackupId = preBackup.backupId
          }

          if (i > 0) await delayMs(pacingMs, job.controller.signal)

          // B6 / R4: Re-verify window + running state right before each entry write
          await assertRestoreGuardAllows(backupScriptIds, job.controller.signal)
          resetJobStepWatchdog(lockController)

          const writeRes = await laneWriteConfig(entry.kind, entry.id, 'POST', entry.config, job.controller.signal)
          if (writeRes.status < 200 || writeRes.status >= 300) {
            outcomes.push({ kind: entry.kind, id: entry.id, status: 'failed', reason: `HA POST returned ${writeRes.status}` })
            job.state = 'failed'
            job.httpStatus = 502
            job.code = 'write-failed'
            job.error = `HA returned ${writeRes.status}`
            job.result = { entries: outcomes }
            return
          }
          if (entry.kind === 'script') wroteScript = true
          else wroteAuto = true

          // Read back & verify canonical hash
          const readBack = await laneGetConfig(entry.kind, entry.id, job.controller.signal)
          if (readBack.status !== 200 || !readBack.config) {
            outcomes.push({ kind: entry.kind, id: entry.id, status: 'failed', reason: 'read-back missing' })
            job.state = 'failed'
            job.httpStatus = 502
            job.code = 'readback-failed'
            job.error = 'post-restore read-back failed'
            job.result = { entries: outcomes }
            return
          }
          const readSha = sha256Hex(canonicalJson(readBack.config))
          if (readSha !== entry.sha256) {
            outcomes.push({ kind: entry.kind, id: entry.id, status: 'failed', reason: 'read-back hash mismatch' })
            job.state = 'failed'
            job.httpStatus = 502
            job.code = 'readback-mismatch'
            job.error = 'post-restore read-back did not match'
            job.result = { entries: outcomes }
            return
          }

          const preBackupId = (entry as unknown as { _preBackupId?: string })._preBackupId
          outcomes.push({
            kind: entry.kind,
            id: entry.id,
            status: 'restored',
            ...(preBackupId ? { backupId: preBackupId } : {}),
          })
          job.done = i + 1
        }

        if (wroteScript) {
          await assertRestoreGuardAllows(backupScriptIds, job.controller.signal)
          resetJobStepWatchdog(lockController)
          const rScript = await callReload('script', job.controller.signal)
          if (rScript.status < 200 || rScript.status >= 300) {
            throw new LaneError(502, 'reload-failed', `Home Assistant script reload returned ${rScript.status}`)
          }
        }
        if (wroteAuto) {
          await assertRestoreGuardAllows(backupScriptIds, job.controller.signal)
          resetJobStepWatchdog(lockController)
          const rAuto = await callReload('automation', job.controller.signal)
          if (rAuto.status < 200 || rAuto.status >= 300) {
            throw new LaneError(502, 'reload-failed', `Home Assistant automation reload returned ${rAuto.status}`)
          }
        }
        invalidateDiscoveryAndPlans()
        markOpSpent(restoreOpId)
        job.currentId = null
        job.state = 'done'
        job.result = {
          entries: outcomes,
          note:
            mode === 'recreate'
              ? 'Entity registry renames and prior off state are not restored automatically.'
              : undefined,
        }
      } catch (err) {
        invalidateDiscoveryAndPlans()
        if (job.controller.signal.aborted || (err instanceof LaneError && err.code === 'cancelled')) {
          job.state = 'cancelled'
          job.httpStatus = 499
          job.code = 'cancelled'
          job.error = 'restore cancelled'
        } else if (err instanceof LaneError) {
          job.state = 'failed'
          job.httpStatus = err.status
          job.code = err.code
          job.error = err.message
        } else {
          job.state = 'failed'
          job.httpStatus = 500
          job.code = 'restore-failed'
          job.error = 'restore failed'
        }
        job.result = { entries: outcomes }
        safeLog({ event: 'restore-end', jobId: job.jobId, opId: restoreOpId, state: job.state, code: job.code })
      } finally {
        releaseWriteLock(lockController)
        finishJob(job)
      }
    })()

    return job
  }

  const startRollbackJob = (
    rollbackOpId: string,
    record: RollbackRecord,
    lockController: AbortController
  ): JobRecord => {
    const pendingInReverse = [...record.entries].reverse().filter(e => !e.done)
    const job: JobRecord = {
      jobId: crypto.randomUUID(),
      opId: rollbackOpId,
      kind: 'rollback',
      state: 'running',
      done: 0,
      total: pendingInReverse.length,
      currentId: null,
      startedAt: now(),
      controller: lockController,
      holdsWriteLock: true,
    }
    activeJob = job

    void (async () => {
      const outcomes: Array<{ kind: string; id: string; status: string; reason?: string }> = []
      const rollbackScriptIds = record.entries.filter(e => e.kind === 'script').map(e => e.id)
      let wroteScript = Boolean(record.pendingReloadScript)
      let wroteAuto = Boolean(record.pendingReloadAuto)
      let hadFailure = false

      try {
        for (let i = 0; i < pendingInReverse.length; i++) {
          if (job.controller.signal.aborted) throw new LaneError(499, 'cancelled', 'operation cancelled')
          resetJobStepWatchdog(lockController)
          const recEntry = pendingInReverse[i]
          job.currentId = `${recEntry.kind}.${recEntry.id}`

          const backupRes = await readVerifiedBackup(opts.backupDir, `${recEntry.backupId}.json`)
          if (!backupRes.ok) {
            hadFailure = true
            outcomes.push({ kind: recEntry.kind, id: recEntry.id, status: 'failed', reason: backupRes.reason })
            job.done = i + 1
            continue
          }
          const bEntry = backupRes.doc.entries[0]
          if (!bEntry.existed || !bEntry.config) {
            hadFailure = true
            outcomes.push({
              kind: recEntry.kind,
              id: recEntry.id,
              status: 'refused-existed-false',
              reason: 'object did not exist before operation; delete manually in HA',
            })
            job.done = i + 1
            continue
          }

          // B6 / R4: Re-verify window + running state right before each entry check/write
          const stepWin = await assertRestoreGuardAllows(rollbackScriptIds, job.controller.signal)
          const stepResolvedIds = {
            loopId: stepWin.exclusions.loop.resolved ? stepWin.exclusions.loop.configId : '',
            offId: stepWin.exclusions.off.configured && stepWin.exclusions.off.resolved ? stepWin.exclusions.off.configId : '',
          }
          const r3 = checkBackupEntryR3(bEntry, backupRes.doc.operation, stepResolvedIds)
          if (!r3.ok) {
            hadFailure = true
            outcomes.push({ kind: recEntry.kind, id: recEntry.id, status: 'failed', reason: r3.reason })
            job.done = i + 1
            continue
          }

          // Check written-hash binding (I3)
          const liveRes = await laneGetConfig(recEntry.kind, recEntry.id, job.controller.signal)
          if (liveRes.status !== 200 || !liveRes.config) {
            hadFailure = true
            outcomes.push({ kind: recEntry.kind, id: recEntry.id, status: 'conflict', reason: 'object missing or unreadable' })
            job.done = i + 1
            continue
          }
          const liveSha = sha256Hex(canonicalJson(liveRes.config))
          if (liveSha !== recEntry.writtenSha256) {
            hadFailure = true
            outcomes.push({
              kind: recEntry.kind,
              id: recEntry.id,
              status: 'conflict',
              reason: 'object changed after this operation wrote it',
            })
            job.done = i + 1
            continue
          }

          if (wroteScript || wroteAuto) await delayMs(pacingMs, job.controller.signal)

          // Re-verify R4 right before forwarding write
          await assertRestoreGuardAllows(rollbackScriptIds, job.controller.signal)
          resetJobStepWatchdog(lockController)

          const writeRes = await laneWriteConfig(recEntry.kind, recEntry.id, 'POST', bEntry.config, job.controller.signal)
          if (writeRes.status < 200 || writeRes.status >= 300) {
            hadFailure = true
            outcomes.push({ kind: recEntry.kind, id: recEntry.id, status: 'failed', reason: `HA POST returned ${writeRes.status}` })
            job.done = i + 1
            continue
          }
          if (recEntry.kind === 'script') {
            wroteScript = true
            record.pendingReloadScript = true
          } else {
            wroteAuto = true
            record.pendingReloadAuto = true
          }

          const readBack = await laneGetConfig(recEntry.kind, recEntry.id, job.controller.signal)
          if (readBack.status !== 200 || !readBack.config || sha256Hex(canonicalJson(readBack.config)) !== bEntry.sha256) {
            hadFailure = true
            outcomes.push({ kind: recEntry.kind, id: recEntry.id, status: 'failed', reason: 'read-back mismatch' })
            job.done = i + 1
            continue
          }

          recEntry.done = true
          outcomes.push({ kind: recEntry.kind, id: recEntry.id, status: 'restored' })
          job.done = i + 1
        }

        if (wroteScript) {
          await assertRestoreGuardAllows(rollbackScriptIds, job.controller.signal)
          resetJobStepWatchdog(lockController)
          const rScript = await callReload('script', job.controller.signal)
          if (rScript.status < 200 || rScript.status >= 300) {
            throw new LaneError(502, 'reload-failed', `Home Assistant script reload returned ${rScript.status}`)
          }
          record.pendingReloadScript = false
        }
        if (wroteAuto) {
          await assertRestoreGuardAllows(rollbackScriptIds, job.controller.signal)
          resetJobStepWatchdog(lockController)
          const rAuto = await callReload('automation', job.controller.signal)
          if (rAuto.status < 200 || rAuto.status >= 300) {
            throw new LaneError(502, 'reload-failed', `Home Assistant automation reload returned ${rAuto.status}`)
          }
          record.pendingReloadAuto = false
        }
        invalidateDiscoveryAndPlans()

        markOpSpent(rollbackOpId)
        if (record.entries.every(e => e.done) && !record.pendingReloadScript && !record.pendingReloadAuto) {
          rollbackRecords.delete(record.opId)
          markOpSpent(record.opId)
        }

        job.currentId = null
        job.state = 'done'
        job.result = { entries: outcomes, hadFailure }
      } catch (err) {
        invalidateDiscoveryAndPlans()
        if (job.controller.signal.aborted || (err instanceof LaneError && err.code === 'cancelled')) {
          job.state = 'cancelled'
          job.httpStatus = 499
          job.code = 'cancelled'
          job.error = 'rollback cancelled'
        } else if (err instanceof LaneError) {
          job.state = 'failed'
          job.httpStatus = err.status
          job.code = err.code
          job.error = err.message
        } else {
          job.state = 'failed'
          job.httpStatus = 500
          job.code = 'rollback-failed'
          job.error = 'rollback failed'
        }
        job.result = { entries: outcomes, hadFailure: true }
        safeLog({ event: 'rollback-end', jobId: job.jobId, opId: rollbackOpId, state: job.state, code: job.code })
      } finally {
        releaseWriteLock(lockController)
        finishJob(job)
      }
    })()

    return job
  }

  // -------------------------------------------------------------------------------------------
  // Request Handler for /ha-api/*
  // -------------------------------------------------------------------------------------------

  const handleHaApi = async (req: IncomingMessage, res: ServerResponse, pathname: string, hosts: string[]) => {
    const subpath = pathname.slice('/ha-api'.length) // starts with '/'
    const method = req.method ?? 'GET'
    const isDesigner = subpath === '/_designer' || subpath.startsWith('/_designer/')
    const isWrite = method === 'POST' || method === 'DELETE'

    // T7: Allowed methods on /ha-api
    if (method !== 'GET' && method !== 'POST' && method !== 'DELETE') {
      return sendGuardError(res, 405, 'Method not allowed', {}, { Allow: 'GET, POST, DELETE' })
    }
    if (opts.writesDisabled && isWrite) {
      return sendGuardError(res, 403, 'Designer writes are disabled in this mode')
    }

    // Reject duplicate Authorization headers on all /ha-api routes (B4)
    const authHdr = getSingleHeader(req, 'authorization')
    if (authHdr.count > 1) {
      return sendGuardError(res, 403, 'Forbidden')
    }
    const callerAuth = authHdr.count === 1 ? authHdr.value : undefined
    const fromLoopback = isLoopbackAddress(req.socket?.remoteAddress)

    // T5: X-Designer-Write: 1 and Bearer sentinel on all writes and all _designer routes
    let opIdHeader = ''
    if (isWrite || isDesigner) {
      const dw = getSingleHeader(req, 'x-designer-write')
      if (dw.count !== 1 || dw.value !== '1' || callerAuth !== `Bearer ${DEV_TOKEN_SENTINEL}`) {
        return sendGuardError(res, 403, 'Forbidden')
      }
    }

    // G1: X-Designer-Op required on writes (POST / DELETE)
    if (isWrite) {
      const opHdr = getSingleHeader(req, 'x-designer-op')
      if (opHdr.count !== 1 || !UUID_LOWER.test(opHdr.value)) {
        return sendGuardError(res, 403, 'Forbidden')
      }
      opIdHeader = opHdr.value
      if (spentOpIds.has(opIdHeader)) {
        return sendGuardError(res, 403, 'Operation id has already been used')
      }
    }

    // T6 / B1: X-HA-URL forbidden on writes and _designer routes; origin-only validated on GET HA reads
    const haUrlHdr = getSingleHeader(req, 'x-ha-url')
    let targetOrigin = opts.haOrigin
    if (haUrlHdr.count > 0) {
      if (isWrite || isDesigner || haUrlHdr.count > 1) {
        return sendGuardError(res, 403, 'Forbidden')
      }
      const parsedHa = parseHaUrl(haUrlHdr.value)
      if (!parsedHa || !isPrivateHaHost(parsedHa.hostname)) {
        return sendGuardError(res, 403, 'X-HA-URL must be a LAN or loopback Home Assistant origin URL')
      }
      targetOrigin = parsedHa.origin
    }

    // =========================================================================================
    // _designer routes
    // =========================================================================================
    if (isDesigner) {
      if (getSingleHeader(req, 'x-designer-write-scope').count > 0) {
        return sendGuardError(res, 403, 'Scope header is not used on _designer routes')
      }

      // GET /_designer/backups
      if (method === 'GET' && subpath === '/_designer/backups') {
        try {
          const backups = await listBackupSummaries(opts.backupDir)
          return sendJson(res, 200, { backups })
        } catch {
          return sendGuardError(res, 500, 'Could not read backups')
        }
      }

      // GET /_designer/backups/<backupId>
      if (method === 'GET' && subpath.startsWith('/_designer/backups/')) {
        const backupId = subpath.slice('/_designer/backups/'.length)
        if (!SINGLE_BACKUP_ID.test(backupId) && !BUNDLE_BACKUP_ID.test(backupId)) {
          return sendGuardError(res, 403, 'Invalid backup id')
        }
        const verified = await readVerifiedBackup(opts.backupDir, `${backupId}.json`)
        if (!verified.ok) {
          return sendGuardError(res, verified.notFound ? 404 : 403, verified.reason)
        }
        const entryStatus = verified.doc.entries.map(e => ({
          kind: e.kind,
          id: e.id,
          existed: e.existed,
          ...checkBackupEntryR3(e, verified.doc.operation),
        }))
        pruneClosedSummaries()
        const closedSummary =
          verified.doc.operation === 'song-delete' ? closedSummaries.get(verified.doc.opId) : undefined
        return sendJson(res, 200, {
          backupId: verified.backupId,
          backup: verified.doc,
          restorable: entryStatus,
          ...(closedSummary ? { deleteProgress: closedSummary.entries } : {}),
        })
      }

      // GET /_designer/jobs/<jobId>
      if (method === 'GET' && subpath.startsWith('/_designer/jobs/')) {
        const jobId = subpath.slice('/_designer/jobs/'.length)
        if (!UUID_LOWER.test(jobId)) return sendGuardError(res, 403, 'Invalid job id')
        pruneFinishedJobs()
        const job =
          activeJob?.jobId === jobId ? activeJob : finishedJobs.find(j => j.jobId === jobId)
        if (!job) return sendGuardError(res, 404, 'Job not found')
        return sendJson(res, 200, {
          jobId: job.jobId,
          kind: job.kind,
          state: job.state,
          done: job.done,
          total: job.total,
          currentId: job.currentId,
          elapsedMs: (job.finishedAt ?? now()) - job.startedAt,
          ...(job.httpStatus !== undefined ? { httpStatus: job.httpStatus } : {}),
          ...(job.code ? { code: job.code } : {}),
          ...(job.error ? { error: job.error } : {}),
          ...(job.result !== undefined ? { result: job.result } : {}),
        })
      }

      // DELETE /_designer/jobs/<jobId>
      if (method === 'DELETE' && subpath.startsWith('/_designer/jobs/')) {
        const jobId = subpath.slice('/_designer/jobs/'.length)
        if (!UUID_LOWER.test(jobId)) return sendGuardError(res, 403, 'Invalid job id')
        const bodyRes = await readRequestBody(req, 1024)
        if (!bodyRes.ok) return sendGuardError(res, bodyRes.status, bodyRes.error)
        if (bodyRes.raw.length > 0) return sendGuardError(res, 400, 'DELETE must not have a body')
        if (activeJob?.jobId !== jobId) return sendGuardError(res, 404, 'No matching active job')
        activeJob.controller.abort()
        return sendJson(res, 200, { jobId, cancelling: true })
      }

      // POST /_designer/jobs
      if (method === 'POST' && subpath === '/_designer/jobs') {
        const bodyRes = await readRequestBody(req, MAX_SMALL_BODY_BYTES)
        if (!bodyRes.ok) return sendGuardError(res, bodyRes.status, bodyRes.error)
        const parsed = isValidJsonSafe(bodyRes.raw.toString('utf8'))
        if (!parsed.ok || !isPlainObject(parsed.value)) {
          return sendGuardError(res, 400, 'Invalid JSON body')
        }
        const b = parsed.value
        const keys = Object.keys(b)
        const kind = b.kind
        if (kind === 'plan') {
          if (keys.length !== 2 || !keys.includes('songKey') || typeof b.songKey !== 'string' || !PATTERNS.songId.test(b.songKey)) {
            return sendGuardError(res, 400, 'Invalid plan job body')
          }
        } else if (kind === 'delete-proof') {
          if (keys.length !== 2 || !keys.includes('songId') || typeof b.songId !== 'string' || !PATTERNS.songId.test(b.songId)) {
            return sendGuardError(res, 400, 'Invalid delete-proof job body')
          }
          if (opts.installation.songDelete === 'off') {
            return sendGuardError(res, 403, 'songDelete is off')
          }
          return sendGuardError(res, 403, 'delete-proof is not enabled in Slice 2A')
        } else if (kind === 'delete-bundle') {
          if (keys.length !== 2 || !keys.includes('proofJobId') || typeof b.proofJobId !== 'string' || !UUID_LOWER.test(b.proofJobId)) {
            return sendGuardError(res, 400, 'Invalid delete-bundle job body')
          }
          if (opts.installation.songDelete === 'off') {
            return sendGuardError(res, 403, 'songDelete is off')
          }
          return sendGuardError(res, 403, 'delete-bundle is not enabled in Slice 2A')
        } else {
          return sendGuardError(res, 400, 'Unknown job kind')
        }

        if (activeJob) {
          return sendGuardError(res, 409, 'Another job is already running', { code: 'job-active' })
        }
        const cooldown = lane.cooldownSecondsLeft()
        if (cooldown > 0) {
          return sendGuardError(res, 503, 'Home Assistant is busy; do not retry', { code: 'ha-busy', retryAfterSeconds: cooldown }, { 'Retry-After': String(cooldown) })
        }

        // G7 / N3 fanout window check before starting plan
        let winEval: Awaited<ReturnType<typeof evaluateWindowNow>>
        try {
          winEval = await evaluateWindowNow()
        } catch (err) {
          const code = err instanceof LaneError ? err.code : 'ha-unreachable'
          return sendGuardError(res, 503, 'Home Assistant unreachable', { code })
        }
        const runningScripts = findRunningShowScripts(winEval.states)
        const guard = evaluateWriteGuard({
          kind: 'fanout',
          window: winEval.showWindow,
          haReachable: true,
          loop: {
            resolved: winEval.exclusions.loop.resolved,
            running: winEval.exclusions.loop.resolved ? winEval.exclusions.loop.running : false,
          },
          runningScripts,
        })
        if (guard.outcome !== 'allow') {
          const first = guard.reasons[0]
          return sendGuardError(res, 409, first.message, { code: first.code, reasons: guard.reasons })
        }

        markOpSpent(opIdHeader)
        const job = startPlanJob(opIdHeader, b.songKey as string)
        return sendJson(res, 202, { jobId: job.jobId })
      }

      // POST /_designer/restore
      if (method === 'POST' && subpath === '/_designer/restore') {
        const bodyRes = await readRequestBody(req, MAX_SMALL_BODY_BYTES)
        if (!bodyRes.ok) return sendGuardError(res, bodyRes.status, bodyRes.error)
        const parsed = isValidJsonSafe(bodyRes.raw.toString('utf8'))
        if (!parsed.ok || !isPlainObject(parsed.value)) {
          return sendGuardError(res, 400, 'Invalid JSON body')
        }
        const b = parsed.value
        const keys = Object.keys(b).sort()
        if (
          keys.length !== 2 ||
          keys[0] !== 'backupId' ||
          keys[1] !== 'mode' ||
          typeof b.backupId !== 'string' ||
          (b.mode !== 'recreate' && b.mode !== 'overwrite')
        ) {
          return sendGuardError(res, 400, 'Restore body must contain only { backupId, mode }')
        }
        const backupId = b.backupId
        const mode = b.mode
        if (!SINGLE_BACKUP_ID.test(backupId) && !BUNDLE_BACKUP_ID.test(backupId)) {
          return sendGuardError(res, 400, 'Invalid backupId')
        }

        let expectSha: string | undefined
        const expectHdr = getSingleHeader(req, 'x-designer-expect-sha256')
        if (expectHdr.count > 1) return sendGuardError(res, 403, 'Invalid X-Designer-Expect-Sha256')
        if (expectHdr.count === 1) {
          if (!SHA256_OR_ABSENT.test(expectHdr.value)) return sendGuardError(res, 403, 'Invalid X-Designer-Expect-Sha256')
          expectSha = expectHdr.value
        }

        const verified = await readVerifiedBackup(opts.backupDir, `${backupId}.json`)
        if (!verified.ok) {
          return sendGuardError(res, verified.notFound ? 404 : 403, verified.reason)
        }
        const backup = verified.doc

        if (backup.operation === 'song-delete' && mode !== 'recreate') {
          return sendGuardError(res, 400, 'song-delete backups require mode "recreate"')
        }
        if (backup.operation !== 'song-delete' && mode !== 'overwrite') {
          return sendGuardError(res, 400, 'single backups require mode "overwrite"')
        }

        // R2 precondition 1 (cheap offline check) + non-loop R3 check before touching HA
        for (const entry of backup.entries) {
          if (mode === 'overwrite' && !entry.existed) {
            return sendGuardError(res, 409, `Cannot restore absent object ${entry.kind}.${entry.id}; delete manually if created`, {
              code: 'existed-false',
            })
          }
          if (backup.operation !== 'playlist-loop-update') {
            const r3 = checkBackupEntryR3(entry, backup.operation)
            if (!r3.ok) {
              return sendGuardError(res, 409, `Restore refused by R3: ${r3.reason}`, { code: 'r3-refused' })
            }
          }
        }

        const cooldown = lane.cooldownSecondsLeft()
        if (cooldown > 0) {
          return sendGuardError(res, 503, 'Home Assistant is busy; do not retry', { code: 'ha-busy', retryAfterSeconds: cooldown }, { 'Retry-After': String(cooldown) })
        }
        if (activeJob || writeLock) {
          return sendGuardError(res, 409, 'Another operation is already in progress', { code: 'busy' })
        }

        // Rate window I1: charge entries.length against restore1m before any write
        const t = now()
        pruneWindow(restore1m, 60_000, t)
        if (restore1m.length + backup.entries.length > RATE_RESTORE_1M_LIMIT) {
          return sendGuardError(res, 429, 'Restore rate limit exceeded', { code: 'rate-limit' }, { 'Retry-After': '15' })
        }

        // G7 / R4 hard blocks
        let winEval: Awaited<ReturnType<typeof evaluateWindowNow>>
        try {
          winEval = await evaluateWindowNow()
        } catch (err) {
          const code = err instanceof LaneError ? err.code : 'ha-unreachable'
          return sendGuardError(res, 503, 'Home Assistant unreachable', { code })
        }
        const runningScripts = findRunningShowScripts(
          winEval.states,
          backup.entries.filter(e => e.kind === 'script').map(e => e.id)
        )
        const guard = evaluateWriteGuard({
          kind: 'restore',
          window: winEval.showWindow,
          haReachable: true,
          loop: {
            resolved: winEval.exclusions.loop.resolved,
            running: winEval.exclusions.loop.resolved ? winEval.exclusions.loop.running : false,
          },
          runningScripts,
        })
        if (guard.outcome !== 'allow') {
          const first = guard.reasons[0]
          return sendGuardError(res, 409, first.message, { code: first.code, reasons: guard.reasons })
        }

        // N-B3 target identity check + I-f strict loopId/offId R3 vocabulary binding
        const loopId = winEval.exclusions.loop.resolved ? winEval.exclusions.loop.configId : ''
        const offId = winEval.exclusions.off.configured && winEval.exclusions.off.resolved ? winEval.exclusions.off.configId : ''
        for (const entry of backup.entries) {
          if (entry.kind === 'automation' && mode === 'overwrite') {
            if (backup.operation === 'playlist-loop-update') {
              if (entry.id !== loopId && entry.id !== offId) {
                return sendGuardError(res, 409, 'Backup automation id does not match resolved loop or off id', { code: 'precondition-failed' })
              }
            } else if (entry.id === loopId || entry.id === offId) {
              return sendGuardError(res, 409, 'A non-loop backup cannot overwrite the resolved loop or off automation', { code: 'precondition-failed' })
            }
          }
          if (backup.operation === 'playlist-loop-update') {
            const r3 = checkBackupEntryR3(entry, backup.operation, { loopId, offId })
            if (!r3.ok) {
              return sendGuardError(res, 409, `Restore refused by R3: ${r3.reason}`, { code: 'r3-refused' })
            }
          }
        }

        const lockCtrl = acquireWriteLock(opIdHeader, 'job')
        if (!lockCtrl) return sendGuardError(res, 409, 'Write lock busy', { code: 'busy' })

        for (let k = 0; k < backup.entries.length; k++) restore1m.push(t)
        const job = startRestoreJob(opIdHeader, backup, mode, expectSha, winEval.exclusions, lockCtrl)
        return sendJson(res, 202, { jobId: job.jobId })
      }

      // POST /_designer/rollback
      if (method === 'POST' && subpath === '/_designer/rollback') {
        const bodyRes = await readRequestBody(req, MAX_SMALL_BODY_BYTES)
        if (!bodyRes.ok) return sendGuardError(res, bodyRes.status, bodyRes.error)
        const parsed = isValidJsonSafe(bodyRes.raw.toString('utf8'))
        if (!parsed.ok || !isPlainObject(parsed.value)) {
          return sendGuardError(res, 400, 'Invalid JSON body')
        }
        const b = parsed.value
        const keys = Object.keys(b)
        if (keys.length !== 1 || keys[0] !== 'opId' || typeof b.opId !== 'string' || !UUID_LOWER.test(b.opId)) {
          return sendGuardError(res, 400, 'Rollback body must contain only { opId } with a lowercase UUID')
        }
        if (b.opId === opIdHeader) {
          return sendGuardError(res, 400, 'Rollback X-Designer-Op must differ from target body.opId')
        }

        const rec = getValidRollbackRecord(b.opId)
        if (!rec) {
          return sendGuardError(res, 409, 'no rollback record', { code: 'no-rollback-record' })
        }
        const pending = rec.entries.filter(e => !e.done)
        if (pending.length === 0 && !rec.pendingReloadScript && !rec.pendingReloadAuto) {
          rollbackRecords.delete(b.opId)
          return sendGuardError(res, 409, 'no rollback record', { code: 'no-rollback-record' })
        }

        const cooldown = lane.cooldownSecondsLeft()
        if (cooldown > 0) {
          return sendGuardError(res, 503, 'Home Assistant is busy; do not retry', { code: 'ha-busy', retryAfterSeconds: cooldown }, { 'Retry-After': String(cooldown) })
        }
        if (activeJob || writeLock) {
          return sendGuardError(res, 409, 'Another operation is already in progress', { code: 'busy' })
        }

        const t = now()
        pruneWindow(restore1m, 60_000, t)
        const rateCharge = Math.max(1, pending.length)
        if (restore1m.length + rateCharge > RATE_RESTORE_1M_LIMIT) {
          return sendGuardError(res, 429, 'Restore rate limit exceeded', { code: 'rate-limit' }, { 'Retry-After': '15' })
        }

        // B6 / R4 hard block check on rollback admission
        try {
          await assertRestoreGuardAllows(rec.entries.filter(e => e.kind === 'script').map(e => e.id))
        } catch (err) {
          if (err instanceof LaneError) {
            return sendGuardError(res, err.status, err.message, { code: err.code })
          }
          return sendGuardError(res, 503, 'Home Assistant unreachable', { code: 'ha-unreachable' })
        }

        const lockCtrl = acquireWriteLock(opIdHeader, 'job')
        if (!lockCtrl) return sendGuardError(res, 409, 'Write lock busy', { code: 'busy' })

        for (let k = 0; k < rateCharge; k++) restore1m.push(t)
        const job = startRollbackJob(opIdHeader, rec, lockCtrl)
        return sendJson(res, 202, { jobId: job.jobId })
      }

      return sendGuardError(res, 403, 'Forbidden')
    }

    // =========================================================================================
    // GET allowlist (T9, B1, B4)
    // =========================================================================================
    if (method === 'GET') {
      // 1. /ha-api/
      if (subpath === '/') {
        try {
          const target = buildUpstreamUrl(targetOrigin, '/api/')
          const { headers } = passthroughAuthHeaders(callerAuth, target, fromLoopback)
          const up = await performHttpRequest(target, {
            expectedOrigin: targetOrigin,
            method: 'GET',
            headers,
            timeoutMs: fastReadTimeoutMs,
          })
          res.writeHead(up.status, up.headers)
          res.end(up.body)
        } catch (err) {
          sendGuardError(res, err instanceof LaneError && err.status === 403 ? 403 : 502, err instanceof LaneError ? err.message : 'Home Assistant did not answer')
        }
        return
      }

      // 2. /ha-api/config
      if (subpath === '/config') {
        try {
          const target = buildUpstreamUrl(targetOrigin, '/api/config')
          const { headers } = passthroughAuthHeaders(callerAuth, target, fromLoopback)
          const up = await performHttpRequest(target, {
            expectedOrigin: targetOrigin,
            method: 'GET',
            headers,
            timeoutMs: fastReadTimeoutMs,
          })
          res.writeHead(up.status, up.headers)
          res.end(up.body)
        } catch {
          sendGuardError(res, 502, 'Home Assistant did not answer')
        }
        return
      }

      // 3. /ha-api/states (browser-facing 5s cache + in-flight dedupe, partitioned by origin + auth discriminator)
      if (subpath === '/states') {
        let target: URL
        let headers: http.OutgoingHttpHeaders
        let resolvedAuth: string | undefined
        try {
          target = buildUpstreamUrl(targetOrigin, '/api/states')
          const resolved = passthroughAuthHeaders(callerAuth, target, fromLoopback)
          headers = resolved.headers
          resolvedAuth = resolved.resolvedAuth
        } catch (err) {
          return sendGuardError(res, err instanceof LaneError ? err.status : 403, err instanceof LaneError ? err.message : 'Forbidden')
        }
        const authDiscriminator = resolvedAuth ? sha256Hex(resolvedAuth) : 'anon'
        const key = `${targetOrigin}|${authDiscriminator}`
        const cached = statesCache.get(key)
        if (cached && now() - cached.at <= statesCacheTtlMs) {
          res.writeHead(cached.res.status, cached.res.headers)
          res.end(cached.res.body)
          return
        }
        if (cached) statesCache.delete(key)
        let pending = statesInFlight.get(key)
        if (!pending) {
          pending = performHttpRequest(target, {
            expectedOrigin: targetOrigin,
            method: 'GET',
            headers,
            timeoutMs: fastReadTimeoutMs,
          })
          statesInFlight.set(key, pending)
        }
        try {
          const up = await pending
          if (up.status === 200) {
            pruneStatesCache()
            statesCache.set(key, { at: now(), res: up })
            if (targetOrigin === opts.haOrigin && opts.haToken !== '' && resolvedAuth === `Bearer ${opts.haToken}`) {
              const parsed = isValidJsonSafe(up.body.toString('utf8'))
              if (parsed.ok && Array.isArray(parsed.value)) {
                tryClearRollbackAfterReadback(parsed.value as HaStateLike[])
              }
            }
          }
          res.writeHead(up.status, up.headers)
          res.end(up.body)
        } catch {
          sendGuardError(res, 502, 'Home Assistant did not answer')
        } finally {
          if (statesInFlight.get(key) === pending) statesInFlight.delete(key)
        }
        return
      }

      // 4. /ha-api/states/<entity_id>
      if (subpath.startsWith('/states/')) {
        const entityId = subpath.slice('/states/'.length)
        if (!ENTITY_ID_STRICT.test(entityId)) return sendGuardError(res, 403, 'Forbidden')
        try {
          const target = buildUpstreamUrl(targetOrigin, `/api/states/${entityId}`)
          const { headers, resolvedAuth } = passthroughAuthHeaders(callerAuth, target, fromLoopback)
          const up = await performHttpRequest(target, {
            expectedOrigin: targetOrigin,
            method: 'GET',
            headers,
            timeoutMs: fastReadTimeoutMs,
          })
          if (up.status === 200 && targetOrigin === opts.haOrigin && opts.haToken !== '' && resolvedAuth === `Bearer ${opts.haToken}`) {
            const parsed = isValidJsonSafe(up.body.toString('utf8'))
            if (parsed.ok && isPlainObject(parsed.value) && typeof parsed.value.entity_id === 'string') {
              tryClearRollbackAfterReadback([parsed.value as unknown as HaStateLike])
            }
          }
          res.writeHead(up.status, up.headers)
          res.end(up.body)
        } catch {
          sendGuardError(res, 502, 'Home Assistant did not answer')
        }
        return
      }

      // 5. /ha-api/config/script/config/<id> (via real HA config lane only when targetOrigin === opts.haOrigin)
      if (subpath.startsWith('/config/script/config/')) {
        const id = subpath.slice('/config/script/config/'.length)
        if (!PATTERNS.scriptObjectId.test(id)) return sendGuardError(res, 403, 'Forbidden')
        const ctrl = new AbortController()
        res.on('close', () => {
          if (!res.writableFinished) ctrl.abort()
        })
        try {
          const target = buildUpstreamUrl(targetOrigin, `/api/config/script/config/${id}`)
          const { headers } = passthroughAuthHeaders(callerAuth, target, fromLoopback)
          if (targetOrigin === opts.haOrigin) {
            const cfg = await laneGetConfig('script', id, ctrl.signal, headers)
            if (ctrl.signal.aborted) return
            res.writeHead(cfg.status, cfg.headers)
            res.end(cfg.rawBody)
          } else {
            // Foreign X-HA-URL never enters real HA's config lane, cooldown, or window budget (B1)
            const up = await performHttpRequest(target, {
              expectedOrigin: targetOrigin,
              method: 'GET',
              headers,
              timeoutMs: scriptTimeoutMs,
            })
            if (ctrl.signal.aborted) return
            res.writeHead(up.status, up.headers)
            res.end(up.body)
          }
        } catch (err) {
          if (ctrl.signal.aborted) return
          if (err instanceof LaneError) {
            sendGuardError(
              res,
              err.status,
              err.message,
              { code: err.code },
              err.retryAfterSeconds ? { 'Retry-After': String(err.retryAfterSeconds) } : {}
            )
          } else {
            sendGuardError(res, 502, 'Home Assistant did not answer')
          }
        }
        return
      }

      // 6. /ha-api/config/automation/config/<id> (via real HA config lane only when targetOrigin === opts.haOrigin)
      if (subpath.startsWith('/config/automation/config/')) {
        const id = subpath.slice('/config/automation/config/'.length)
        if (!PATTERNS.automationConfigId.test(id)) return sendGuardError(res, 403, 'Forbidden')
        const ctrl = new AbortController()
        res.on('close', () => {
          if (!res.writableFinished) ctrl.abort()
        })
        try {
          const target = buildUpstreamUrl(targetOrigin, `/api/config/automation/config/${id}`)
          const { headers } = passthroughAuthHeaders(callerAuth, target, fromLoopback)
          if (targetOrigin === opts.haOrigin) {
            const cfg = await laneGetConfig('automation', id, ctrl.signal, headers)
            if (ctrl.signal.aborted) return
            res.writeHead(cfg.status, cfg.headers)
            res.end(cfg.rawBody)
          } else {
            // Foreign X-HA-URL never enters real HA's config lane, cooldown, or window budget (B1)
            const up = await performHttpRequest(target, {
              expectedOrigin: targetOrigin,
              method: 'GET',
              headers,
              timeoutMs: automationTimeoutMs,
            })
            if (ctrl.signal.aborted) return
            res.writeHead(up.status, up.headers)
            res.end(up.body)
          }
        } catch (err) {
          if (ctrl.signal.aborted) return
          if (err instanceof LaneError) {
            sendGuardError(
              res,
              err.status,
              err.message,
              { code: err.code },
              err.retryAfterSeconds ? { 'Retry-After': String(err.retryAfterSeconds) } : {}
            )
          } else {
            sendGuardError(res, 502, 'Home Assistant did not answer')
          }
        }
        return
      }

      // Anything else on GET /ha-api is denied (T9)
      return sendGuardError(res, 403, 'Forbidden')
    }

    // =========================================================================================
    // POST / DELETE on HA routes (G2 -> G3 -> G5 -> G8 -> G6a -> G7 -> G4 -> G6b -> G9)
    // =========================================================================================

    // G2: Scope & route allowlist
    const scopeHdr = getSingleHeader(req, 'x-designer-write-scope')
    if (scopeHdr.count > 1) return sendGuardError(res, 403, 'Forbidden')
    const scope = scopeHdr.count === 1 ? scopeHdr.value : undefined
    if (
      scope !== undefined &&
      scope !== 'playlist-loop' &&
      scope !== 'off-automation' &&
      scope !== 'song-delete'
    ) {
      return sendGuardError(res, 403, 'Invalid write scope')
    }

    let routeKind:
      | 'script-config'
      | 'automation-config'
      | 'script-turn-on'
      | 'script-reload'
      | 'automation-reload'
    let targetId = ''

    if (subpath.startsWith('/config/script/config/')) {
      routeKind = 'script-config'
      targetId = subpath.slice('/config/script/config/'.length)
      if (scope === 'playlist-loop' || scope === 'off-automation') {
        return sendGuardError(res, 403, 'Scope not allowed on script config')
      }
      if (method === 'POST' && scope === 'song-delete') {
        return sendGuardError(res, 403, 'POST not allowed under song-delete scope')
      }
      if (method === 'DELETE' && scope === undefined && !isScratchId(targetId)) {
        return sendGuardError(res, 403, 'Only tmp_designer_* scripts may be deleted without song-delete scope')
      }
    } else if (subpath.startsWith('/config/automation/config/')) {
      routeKind = 'automation-config'
      targetId = subpath.slice('/config/automation/config/'.length)
      if (method === 'POST' && scope === 'song-delete') {
        return sendGuardError(res, 403, 'POST not allowed under song-delete scope')
      }
      if (method === 'DELETE' && scope !== 'song-delete') {
        return sendGuardError(res, 403, 'DELETE on automations requires song-delete scope')
      }
      if (scope === 'off-automation' && !opts.installation.offAutomation) {
        return sendGuardError(res, 403, 'offAutomation is not configured')
      }
    } else if (method === 'POST' && scope === undefined && subpath === '/services/script/turn_on') {
      routeKind = 'script-turn-on'
    } else if (method === 'POST' && scope === undefined && subpath === '/services/script/reload') {
      routeKind = 'script-reload'
    } else if (method === 'POST' && scope === undefined && subpath === '/services/automation/reload') {
      routeKind = 'automation-reload'
    } else {
      return sendGuardError(res, 403, 'Forbidden')
    }

    let deleteSongId = ''
    if (scope === 'song-delete') {
      if (opts.installation.songDelete === 'off') {
        return sendGuardError(res, 403, 'songDelete is off')
      }
      const songHdr = getSingleHeader(req, 'x-designer-song-id')
      if (songHdr.count !== 1 || !PATTERNS.songId.test(songHdr.value)) {
        return sendGuardError(res, 403, 'Invalid X-Designer-Song-Id')
      }
      if (opts.installation.songDelete === 'scratch' && !songHdr.value.startsWith(SCRATCH_PREFIX)) {
        return sendGuardError(res, 403, 'songDelete scratch mode allows tmp_designer_* song ids only')
      }
      deleteSongId = songHdr.value
    }

    // G3: Target id class, expect-sha256, and repeated opId for same object
    let expectSha256 = ''
    if (routeKind === 'script-config') {
      if (!PATTERNS.scriptObjectId.test(targetId)) return sendGuardError(res, 403, 'Invalid script id')
    } else if (routeKind === 'automation-config') {
      if (!PATTERNS.automationConfigId.test(targetId)) return sendGuardError(res, 403, 'Invalid automation id')
    }

    if (routeKind === 'script-config' || routeKind === 'automation-config') {
      const expectHdr = getSingleHeader(req, 'x-designer-expect-sha256')
      if (expectHdr.count !== 1 || !SHA256_OR_ABSENT.test(expectHdr.value)) {
        return sendGuardError(res, 403, 'Missing or invalid X-Designer-Expect-Sha256')
      }
      expectSha256 = expectHdr.value

      const existingRec = rollbackRecords.get(opIdHeader)
      const objKind = routeKind === 'script-config' ? 'script' : 'automation'
      if (existingRec?.entries.some(e => e.kind === objKind && e.id === targetId)) {
        return sendGuardError(res, 403, 'Repeated X-Designer-Op for the same object')
      }
    }

    // G5: Body size & safe JSON parse
    const bodyCap =
      method === 'DELETE'
        ? 1024
        : scope === 'playlist-loop' || scope === 'off-automation'
          ? MAX_SMALL_BODY_BYTES
          : MAX_DEPLOY_BODY_BYTES

    const bodyRes = await readRequestBody(req, bodyCap)
    if (!bodyRes.ok) return sendGuardError(res, bodyRes.status, bodyRes.error)

    let parsedBody: unknown
    if (method === 'DELETE') {
      if (bodyRes.raw.length > 0) return sendGuardError(res, 400, 'DELETE must not have a body')
    } else {
      const parsed = isValidJsonSafe(bodyRes.raw.toString('utf8'))
      if (!parsed.ok || !isPlainObject(parsed.value)) {
        return sendGuardError(res, 400, 'Request body must be a valid JSON object')
      }
      parsedBody = parsed.value
    }

    // G8: Cooldown, write lock, and rate windows (before any HA GET!)
    const cooldown = lane.cooldownSecondsLeft()
    if (cooldown > 0) {
      return sendGuardError(
        res,
        503,
        'Home Assistant is busy; do not retry',
        { code: 'ha-busy', retryAfterSeconds: cooldown },
        { 'Retry-After': String(cooldown) }
      )
    }
    const lockCtrl = acquireWriteLock(opIdHeader, 'http')
    if (!lockCtrl) {
      return sendGuardError(res, 409, 'Another write is already in progress', { code: 'write-lock-busy' })
    }

    res.on('close', () => {
      if (!res.writableFinished) lockCtrl.abort()
    })

    const abortDeleteSnapshotIfOwned = () => {
      if (scope === 'song-delete' && activeDeleteSnapshot?.opId === opIdHeader) {
        closeActiveDeleteSnapshot()
      }
    }

    try {
      const nowMs = now()
      if (scope === 'song-delete') {
        pruneWindow(delete1m, 60_000, nowMs)
        if (delete1m.length >= RATE_DELETE_1M_LIMIT) {
          return sendGuardError(res, 429, 'Delete rate limit exceeded', { code: 'rate-limit' }, { 'Retry-After': '10' })
        }
        delete1m.push(nowMs)
      } else {
        pruneWindow(ordinary1m, 60_000, nowMs)
        pruneWindow(ordinary10m, 600_000, nowMs)
        if (ordinary1m.length >= RATE_ORDINARY_1M_LIMIT || ordinary10m.length >= RATE_ORDINARY_10M_LIMIT) {
          return sendGuardError(res, 429, 'Write rate limit exceeded', { code: 'rate-limit' }, { 'Retry-After': '15' })
        }
        ordinary1m.push(nowMs)
        ordinary10m.push(nowMs)
      }

      // G6a: Local body validation (zero HA requests!)
      let autoActionScriptId = ''
      if (method === 'POST') {
        if (routeKind === 'script-config') {
          const check = isScratchId(targetId)
            ? isScratchScriptConfig(parsedBody, { allowLegacy: false })
            : isShowScriptConfig(parsedBody, { allowLegacy: false })
          if (!check.ok) return sendGuardError(res, 422, check.reason, { code: 'g6a-rejected' })
        } else if (routeKind === 'automation-config' && scope === undefined) {
          const check = isPerSongAutomationConfig(parsedBody, opts.installation.mqtt.playTopic, {
            allowLegacy: false,
            expectedId: targetId,
          })
          if (!check.ok) return sendGuardError(res, 422, check.reason, { code: 'g6a-rejected' })
          if (isScratchId(targetId) && !check.songKey.startsWith(SCRATCH_PREFIX)) {
            return sendGuardError(res, 422, 'scratch automation payload must start with tmp_designer_', {
              code: 'g6a-rejected',
            })
          }
          autoActionScriptId = check.scriptIds[0]
          // B2 early fail-closed check (before contacting HA): scratch automations may only target scratch scripts
          if (isScratchId(targetId) && !isScratchId(autoActionScriptId)) {
            return sendGuardError(res, 403, 'Scratch automation may only trigger a scratch script')
          }
        } else if (routeKind === 'script-turn-on') {
          const b = parsedBody as Record<string, unknown>
          const bKeys = Object.keys(b)
          if (
            bKeys.length !== 1 ||
            bKeys[0] !== 'entity_id' ||
            typeof b.entity_id !== 'string' ||
            !b.entity_id.startsWith('script.') ||
            !PATTERNS.scriptObjectId.test(b.entity_id.slice('script.'.length))
          ) {
            return sendGuardError(res, 422, 'script/turn_on body must be exactly { entity_id: "script.<id>" }', {
              code: 'g6a-rejected',
            })
          }
        } else if (routeKind === 'script-reload' || routeKind === 'automation-reload') {
          if (Object.keys(parsedBody as Record<string, unknown>).length !== 0) {
            return sendGuardError(res, 422, 'reload body must be {}', { code: 'g6a-rejected' })
          }
        }
      }

      // G7: Fresh uncached /states + /config, loop check, window check, I4 time-zone check
      let winEval: Awaited<ReturnType<typeof evaluateWindowNow>>
      try {
        winEval = await evaluateWindowNow()
      } catch (err) {
        abortDeleteSnapshotIfOwned()
        const code = err instanceof LaneError ? err.code : 'ha-unreachable'
        return sendGuardError(res, 503, 'Home Assistant unreachable', { code })
      }

      const planHdr = getSingleHeader(req, 'x-designer-plan')
      if (planHdr.count > 1) return sendGuardError(res, 403, 'Invalid X-Designer-Plan')
      let namedPlan: CachedPlan | null = null
      if (planHdr.count === 1) {
        if (!UUID_LOWER.test(planHdr.value)) return sendGuardError(res, 403, 'Invalid X-Designer-Plan')
        namedPlan = findPlanByJobId(planHdr.value)
        if (!namedPlan) return sendGuardError(res, 409, 'Plan expired or unknown', { code: 'plan-expired' })
      }

      const windowAckHdr = getSingleHeader(req, 'x-designer-window-ack')
      if (windowAckHdr.count > 1) return sendGuardError(res, 403, 'Invalid X-Designer-Window-Ack')
      const windowAck = windowAckHdr.count === 1 && windowAckHdr.value === '1'

      const extraRunningIds = [
        ...(namedPlan ? namedPlan.plan.allowedScriptIds : []),
        ...(routeKind === 'script-config' ? [targetId] : []),
        ...(routeKind === 'script-turn-on'
          ? [((parsedBody as Record<string, unknown>).entity_id as string).slice('script.'.length)]
          : []),
      ]
      const runningScripts = findRunningShowScripts(winEval.states, extraRunningIds)

      const guardKind: GuardKind =
        scope === 'song-delete'
          ? 'delete'
          : scope === 'playlist-loop' || scope === 'off-automation'
            ? 'timeWrite'
            : 'write'

      const guard = evaluateWriteGuard({
        kind: guardKind,
        window: winEval.showWindow,
        haReachable: true,
        loop: {
          resolved: winEval.exclusions.loop.resolved,
          running: winEval.exclusions.loop.resolved ? winEval.exclusions.loop.running : false,
        },
        runningScripts,
        zone: winEval.zone,
        // script/turn_on (Test button) does not require the window checkbox (ADR-007 section 6).
        windowAck: routeKind === 'script-turn-on' ? true : windowAck,
      })

      if (guard.outcome !== 'allow') {
        abortDeleteSnapshotIfOwned()
        const first = guard.reasons[0]
        const status = first.code === 'time-zone-unverified' ? 503 : 409
        return sendGuardError(res, status, first.message, { code: first.code, reasons: guard.reasons })
      }

      // G4 / G6b: Scope targets, plan membership, in-place ack, and delete snapshot admission
      if (scope === 'playlist-loop') {
        if (!winEval.exclusions.loop.resolved || targetId !== winEval.exclusions.loop.configId) {
          return sendGuardError(res, 403, 'Target does not match resolved playlistLoop id')
        }
        if (!opts.scopedValidators?.validateLoopBody) {
          return sendGuardError(res, 422, 'playlist-loop scope requires Slice 3b-3 validator (not enabled)', {
            code: 'scope-unavailable',
          })
        }
      } else if (scope === 'off-automation') {
        if (!winEval.exclusions.off.configured || !winEval.exclusions.off.resolved || targetId !== winEval.exclusions.off.configId) {
          return sendGuardError(res, 403, 'Target does not match resolved offAutomation id')
        }
        if (!opts.scopedValidators?.validateOffBody) {
          return sendGuardError(res, 422, 'off-automation scope requires Slice 3b-3 validator (not enabled)', {
            code: 'scope-unavailable',
          })
        }
      } else if (scope === 'song-delete') {
        if (
          method !== 'DELETE' ||
          !activeDeleteSnapshot ||
          activeDeleteSnapshot.opId !== opIdHeader ||
          activeDeleteSnapshot.songId !== deleteSongId
        ) {
          return sendGuardError(res, 409, 'no verified delete bundle for this operation', { code: 'no-bundle' })
        }
        const t = now()
        if (t - activeDeleteSnapshot.lastSuccessAt > SNAPSHOT_SLIDING_MS || t - activeDeleteSnapshot.startedAt > SNAPSHOT_MAX_MS) {
          const deleted = activeDeleteSnapshot.entries.filter(e => e.deleted).map(e => ({ kind: e.kind, id: e.id }))
          const remaining = activeDeleteSnapshot.entries.filter(e => !e.deleted).map(e => ({ kind: e.kind, id: e.id }))
          closeActiveDeleteSnapshot()
          return sendGuardError(res, 409, 'snapshot expired', { code: 'snapshot-expired', deleted, remaining })
        }
        const objKind = routeKind === 'script-config' ? 'script' : 'automation'
        const nextPending = activeDeleteSnapshot.entries.find(e => !e.deleted)
        if (!nextPending || nextPending.kind !== objKind || nextPending.id !== targetId) {
          closeActiveDeleteSnapshot()
          return sendGuardError(res, 403, 'Delete target must be the next leaves-first entry in the bundle')
        }
        // I-a: Live-loop re-check on every DELETE (409 if deleteSongId still appears in the live loop config)
        if (!winEval.exclusions.loop.resolved) {
          closeActiveDeleteSnapshot()
          return sendGuardError(res, 409, 'Playlist loop could not be resolved', { code: 'loop-unresolved' })
        }
        const loopRes = await laneGetConfig('automation', winEval.exclusions.loop.configId, lockCtrl.signal)
        if (loopRes.status !== 200 || !loopRes.config) {
          closeActiveDeleteSnapshot()
          return sendGuardError(res, 503, 'Live playlist loop config could not be read', { code: 'loop-unreadable' })
        }
        if (loopConfigContainsSong(loopRes.config, deleteSongId)) {
          closeActiveDeleteSnapshot()
          return sendGuardError(res, 409, `Song "${deleteSongId}" is still referenced in the live playlist loop`, {
            code: 'song-in-loop',
          })
        }
      } else if (routeKind === 'script-reload' || routeKind === 'automation-reload') {
        // Reloads have no G9 pre-image/backup.
        if (lockCtrl.signal.aborted) return sendGuardError(res, 499, 'cancelled')
        const up = await callReload(routeKind === 'script-reload' ? 'script' : 'automation', lockCtrl.signal)
        if (up.status >= 200 && up.status < 300) {
          const rec = rollbackRecords.get(opIdHeader)
          if (rec) {
            if (routeKind === 'script-reload') rec.reloadedScripts = true
            else rec.reloadedAutomation = true
          }
        }
        invalidateDiscoveryAndPlans()
        safeLog({
          event: 'ha-reload',
          method,
          path: subpath,
          opId: opIdHeader,
          status: up.status,
        })
        if (!res.destroyed && !res.writableEnded && !lockCtrl.signal.aborted) {
          res.writeHead(up.status, up.headers)
          res.end(up.body)
        }
        return
      } else if (routeKind === 'script-turn-on') {
        const scriptId = ((parsedBody as Record<string, unknown>).entity_id as string).slice('script.'.length)
        const inTier = isScratchId(scriptId) || isPrefixId(scriptId, opts.installation.scriptPrefix)
        if (!inTier) {
          if (!namedPlan) return sendGuardError(res, 403, 'A finished plan is required to test an existing script', { code: 'no-plan' })
          if (!namedPlan.plan.allowedScriptIds.includes(scriptId)) {
            return sendGuardError(res, 403, 'Script id is not in plan allowlist')
          }
        }
        const turnOnUrl = buildUpstreamUrl(opts.haOrigin, '/api/services/script/turn_on')
        const up = await performHttpRequest(turnOnUrl, {
          expectedOrigin: opts.haOrigin,
          method: 'POST',
          headers: internalHaAuthHeader(turnOnUrl),
          body: Buffer.from(JSON.stringify({ entity_id: `script.${scriptId}` }), 'utf8'),
          timeoutMs: 30_000,
        })
        if (!res.destroyed && !res.writableEnded && !lockCtrl.signal.aborted) {
          res.writeHead(up.status, up.headers)
          res.end(up.body)
        }
        return
      } else if (routeKind === 'script-config' && method === 'POST') {
        const inTier = isScratchId(targetId) || isPrefixId(targetId, opts.installation.scriptPrefix)
        if (!inTier) {
          if (!namedPlan) return sendGuardError(res, 403, 'X-Designer-Plan is required for existing show scripts', { code: 'no-plan' })
          if (!namedPlan.plan.allowedScriptIds.includes(targetId)) {
            return sendGuardError(res, 403, 'Script id is not in the named plan A(show)')
          }
          if (namedPlan.plan.rootId === targetId && !namedPlan.plan.coordinatorUnitValid) {
            return sendGuardError(res, 409, 'Coordinator has refused or shared children; cannot overwrite unit in place', {
              code: 'coordinator-unit-invalid',
            })
          }
          const inPlaceAck = getSingleHeader(req, 'x-designer-inplace-ack')
          if (inPlaceAck.count !== 1 || inPlaceAck.value !== '1') {
            return sendGuardError(res, 409, 'X-Designer-InPlace-Ack: 1 is required for in-place overwrites', {
              code: 'in-place-ack-required',
            })
          }
        }
        // Check every script.turn_on target in sequence is in tier or plan A(show)
        const refs = extractChildScriptIds((parsedBody as Record<string, unknown>).sequence)
        for (const childId of refs.scriptIds) {
          if (isScratchId(targetId)) {
            if (!isScratchId(childId)) return sendGuardError(res, 422, 'Scratch script can call scratch scripts only')
          } else {
            const allowedChild =
              isPrefixId(childId, opts.installation.scriptPrefix) ||
              (namedPlan?.plan.allowedScriptIds.includes(childId) ?? false)
            if (!allowedChild) {
              return sendGuardError(res, 403, `Child script target "${childId}" is outside A(show) and prefix tier`)
            }
          }
        }
      } else if (routeKind === 'automation-config' && method === 'POST') {
        const loopId = winEval.exclusions.loop.resolved ? winEval.exclusions.loop.configId : ''
        const offId = winEval.exclusions.off.configured && winEval.exclusions.off.resolved ? winEval.exclusions.off.configId : ''
        if (targetId === loopId || targetId === offId) {
          return sendGuardError(res, 403, 'Loop and off automations require their own write scopes')
        }

        // B2: Restrict actions[0].target.entity_id (script triggered by automation)
        if (isScratchId(targetId)) {
          if (!isScratchId(autoActionScriptId)) {
            return sendGuardError(res, 403, 'Scratch automation may only target tmp_designer_* scripts')
          }
        } else {
          const allowedTarget =
            isPrefixId(autoActionScriptId, opts.installation.scriptPrefix) ||
            (namedPlan?.plan.allowedScriptIds.includes(autoActionScriptId) ?? false)
          if (!allowedTarget) {
            return sendGuardError(
              res,
              403,
              `Automation target script "${autoActionScriptId}" is outside A(show) and prefix tier`
            )
          }
        }

        const inTier = isScratchId(targetId) || isPrefixId(targetId, opts.installation.scriptPrefix)
        if (!inTier) {
          if (!namedPlan) return sendGuardError(res, 403, 'X-Designer-Plan is required for existing per-song automations', { code: 'no-plan' })
          if (!namedPlan.plan.allowedAutomationIds.includes(targetId)) {
            return sendGuardError(res, 403, 'Automation id is not in the named plan')
          }
          const inPlaceAck = getSingleHeader(req, 'x-designer-inplace-ack')
          if (inPlaceAck.count !== 1 || inPlaceAck.value !== '1') {
            return sendGuardError(res, 409, 'X-Designer-InPlace-Ack: 1 is required for in-place overwrites', {
              code: 'in-place-ack-required',
            })
          }
        } else if (isPrefixId(targetId, opts.installation.scriptPrefix)) {
          // I-e: Class (b) prefix automation POST must never run discovery inline holding writeLock;
          // use the named plan's existingPayloads, or 409 window-fanout / plan-required.
          if (!namedPlan) {
            const windowActive = winEval.showWindow.guardActive === true || winEval.showWindow.unknownStartBeforeEnd
            if (windowActive) {
              return sendGuardError(res, 409, 'Cannot plan or create prefix automation inside the show window', {
                code: 'window-fanout',
              })
            }
            return sendGuardError(res, 409, 'A finished plan (X-Designer-Plan) is required for prefix automation writes', {
              code: 'plan-required',
            })
          }
          const trig = ((parsedBody as Record<string, unknown>).triggers as Array<Record<string, unknown>>)[0]
          const newPayload = String(trig.payload)
          if (
            namedPlan.plan.existingPayloads.includes(newPayload) &&
            namedPlan.plan.matchedAutomation?.configId !== targetId
          ) {
            return sendGuardError(res, 409, `Payload "${newPayload}" already used by an existing per-song automation`, {
              code: 'duplicate-payload',
            })
          }
        }
      }

      // =======================================================================================
      // G9: Pre-image, stale hash, pre-image check, backup, final states, forward through lane
      // =======================================================================================
      const objKind = routeKind === 'script-config' ? 'script' : 'automation'
      const preRes = await laneGetConfig(objKind, targetId, lockCtrl.signal)
      if (preRes.status !== 200 && preRes.status !== 404) {
        abortDeleteSnapshotIfOwned()
        return sendGuardError(res, 503, `Pre-image read returned ${preRes.status}`, { code: 'preimage-failed' })
      }
      const existed = preRes.status === 200 && preRes.config !== undefined
      const actualPreSha = existed ? sha256Hex(canonicalJson(preRes.config)) : 'absent'

      // D1: Ordinary deploys never create a numeric/non-prefix id
      if (
        method === 'POST' &&
        scope === undefined &&
        !existed &&
        !isScratchId(targetId) &&
        !isPrefixId(targetId, opts.installation.scriptPrefix)
      ) {
        return sendGuardError(res, 403, 'Ordinary deploys cannot create non-prefix ids')
      }

      if (actualPreSha !== expectSha256) {
        abortDeleteSnapshotIfOwned()
        return sendGuardError(res, 409, 'Pre-image changed since dry run (stale write)', { code: 'stale-preimage' })
      }

      // G9 step 3: Pre-image validation (and whole-body validation for scoped loop/off)
      if (existed && preRes.config) {
        if (objKind === 'script') {
          const check = isScratchId(targetId)
            ? isScratchScriptConfig(preRes.config, { allowLegacy: true })
            : isShowScriptConfig(preRes.config, { allowLegacy: true })
          if (!check.ok) {
            abortDeleteSnapshotIfOwned()
            return sendGuardError(res, 422, `Existing script pre-image failed check: ${check.reason}`, {
              code: 'preimage-rejected',
            })
          }
        } else if (scope === 'playlist-loop') {
          const resLoop = opts.scopedValidators!.validateLoopBody!(parsedBody, preRes.config, opts.installation)
          if (!resLoop.ok) {
            return sendGuardError(res, 422, resLoop.reason ?? 'Loop validation failed', { code: 'loop-rejected' })
          }
        } else if (scope === 'off-automation') {
          const resOff = opts.scopedValidators!.validateOffBody!(parsedBody, preRes.config, opts.installation)
          if (!resOff.ok) {
            return sendGuardError(res, 422, resOff.reason ?? 'Off automation validation failed', { code: 'off-rejected' })
          }
        } else {
          const preAuto = isPerSongAutomationConfig(preRes.config, opts.installation.mqtt.playTopic, {
            allowLegacy: true,
            requireScratch: isScratchId(targetId),
          })
          if (!preAuto.ok) {
            abortDeleteSnapshotIfOwned()
            return sendGuardError(res, 422, `Existing automation pre-image failed check: ${preAuto.reason}`, {
              code: 'preimage-rejected',
            })
          }
          if (method === 'POST') {
            const newTrig = ((parsedBody as Record<string, unknown>).triggers as Array<Record<string, unknown>>)[0]
            if (String(newTrig.payload) !== preAuto.songKey) {
              return sendGuardError(res, 422, 'Existing per-song automation payload is immutable', {
                code: 'immutable-payload',
              })
            }
          }
        }
      } else if (scope === 'playlist-loop' || scope === 'off-automation') {
        return sendGuardError(res, 409, 'Resolved loop or off automation does not exist in HA', {
          code: 'preimage-missing',
        })
      }

      // G9 step 4: Write verified backup BEFORE forwarding (song-delete already wrote a verified bundle)
      let backupId = ''
      if (scope === 'song-delete') {
        const nextPending = activeDeleteSnapshot?.entries.find(e => !e.deleted)
        if (!existed || !nextPending || actualPreSha !== nextPending.sha256) {
          abortDeleteSnapshotIfOwned()
          return sendGuardError(res, 409, 'Object changed since delete bundle was created', { code: 'stale-preimage' })
        }
      } else {
        const opType: BackupOperation =
          scope === 'playlist-loop' || scope === 'off-automation'
            ? 'playlist-loop-update'
            : 'script-deploy'

        const backup = await writeVerifiedBackup(opts.backupDir, now(), {
          operation: opType,
          opId: opIdHeader,
          entries: [
            {
              kind: objKind,
              id: targetId,
              entityId: `${objKind}.${targetId}`,
              existed,
              config: existed ? (preRes.config as Record<string, unknown>) : null,
            },
          ],
        })
        backupId = backup.backupId
      }

      // G9 step 5 (I-b): Final fresh /states + /config + evaluateWriteGuard right before forwarding
      const finalWin = await evaluateWindowNow()
      const finalRunning = findRunningShowScripts(finalWin.states, extraRunningIds)
      const finalGuard = evaluateWriteGuard({
        kind: guardKind,
        window: finalWin.showWindow,
        haReachable: true,
        loop: {
          resolved: finalWin.exclusions.loop.resolved,
          running: finalWin.exclusions.loop.resolved ? finalWin.exclusions.loop.running : false,
        },
        runningScripts: finalRunning,
        zone: finalWin.zone,
        windowAck,
      })
      if (finalGuard.outcome !== 'allow') {
        abortDeleteSnapshotIfOwned()
        const first = finalGuard.reasons[0]
        const status = first.code === 'time-zone-unverified' ? 503 : 409
        return sendGuardError(res, status, first.message, { code: first.code, reasons: finalGuard.reasons })
      }

      if (lockCtrl.signal.aborted) {
        abortDeleteSnapshotIfOwned()
        return sendGuardError(res, 499, 'Operation cancelled before forward')
      }

      // G9 step 6 (I-c): Forward re-serialized validated body (never raw bytes) through config lane.
      // Once transmitted to HA, always run cache invalidation, rollback recording, delete snapshot
      // progress, and audit logging even if the client disconnected mid-flight.
      const up = await laneWriteConfig(
        objKind,
        targetId,
        method as 'POST' | 'DELETE',
        method === 'POST' ? parsedBody : undefined,
        lockCtrl.signal
      )

      invalidateStatesCache()
      if (objKind === 'automation') invalidateDiscoveryAndPlans()

      if (scope === 'song-delete' && activeDeleteSnapshot?.opId === opIdHeader) {
        if (up.status >= 200 && up.status < 300) {
          const nextPending = activeDeleteSnapshot.entries.find(e => !e.deleted)
          if (nextPending && nextPending.kind === objKind && nextPending.id === targetId) {
            nextPending.deleted = true
            activeDeleteSnapshot.lastSuccessAt = now()
            if (activeDeleteSnapshot.entries.every(e => e.deleted)) {
              closeActiveDeleteSnapshot()
            }
          }
        } else {
          closeActiveDeleteSnapshot()
        }
      }

      if (method === 'POST' && up.status >= 200 && up.status < 300) {
        let rec = rollbackRecords.get(opIdHeader)
        if (!rec) {
          while (rollbackRecords.size >= MAX_ROLLBACK_RECORDS) {
            const oldestKey = rollbackRecords.keys().next().value
            if (oldestKey) rollbackRecords.delete(oldestKey)
          }
          rec = {
            opId: opIdHeader,
            lastWriteAt: now(),
            entries: [],
            reloadedScripts: false,
            reloadedAutomation: false,
            readBackKeys: new Set(),
          }
          rollbackRecords.set(opIdHeader, rec)
        }
        if (rec.entries.length < MAX_ROLLBACK_ENTRIES) {
          rec.entries.push({
            kind: objKind,
            id: targetId,
            backupId,
            writtenSha256: sha256Hex(canonicalJson(parsedBody)),
            done: false,
          })
          rec.lastWriteAt = now()
        }
      }

      safeLog({
        event: 'ha-write',
        method,
        path: subpath,
        opId: opIdHeader,
        id: targetId,
        status: up.status,
        ...(backupId ? { backupId } : {}),
        ...(lockCtrl.signal.aborted ? { clientDisconnected: true } : {}),
      })

      if (!res.destroyed && !res.writableEnded && !lockCtrl.signal.aborted) {
        res.writeHead(up.status, {
          ...up.headers,
          ...(backupId ? { 'X-Designer-Backup-Id': backupId } : {}),
        })
        res.end(up.body)
      }
    } catch (err) {
      abortDeleteSnapshotIfOwned()
      if (lockCtrl.signal.aborted || (err instanceof LaneError && err.code === 'cancelled')) {
        return sendGuardError(res, 499, 'Operation cancelled')
      }
      if (err instanceof LaneError) {
        return sendGuardError(
          res,
          err.status,
          err.message,
          { code: err.code },
          err.retryAfterSeconds ? { 'Retry-After': String(err.retryAfterSeconds) } : {}
        )
      }
      safeLog({ event: 'ha-write-error', method, path: subpath, opId: opIdHeader, id: targetId, code: 'internal-error' })
      return sendGuardError(res, 500, 'Guard write failed')
    } finally {
      releaseWriteLock(lockCtrl)
    }
  }

  // -------------------------------------------------------------------------------------------
  // Express / Connect middleware entry point
  // -------------------------------------------------------------------------------------------

  const middleware = (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const url = req.url ?? ''
    const queryIdx = url.indexOf('?')
    const pathname = (queryIdx === -1 ? url : url.slice(0, queryIdx)).split('#')[0]
    const hosts = opts.getAllowedHosts()

    if (!isAllowedPeerAndHost(req, hosts) || !isAllowedFetchSite(req, url)) {
      return sendGuardError(res, 403, 'Forbidden')
    }
    if (isSensitivePath(url)) {
      return sendGuardError(res, 403, 'Forbidden')
    }

    const prefix = GUARDED_PREFIXES.find(p => url.startsWith(p))
    if (!prefix) return next()

    if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) {
      return sendGuardError(res, 404, 'Not found')
    }

    const writeRequiredOrigin =
      req.method === 'POST' || req.method === 'DELETE' || req.method === 'PUT' || req.method === 'PATCH'
    if (!checkOrigin(req, hosts, writeRequiredOrigin)) {
      return sendGuardError(res, 403, 'Forbidden')
    }

    if (prefix === '/ha-api') {
      if (pathname === '/ha-api') {
        return sendGuardError(res, 404, 'Not found')
      }
      if (hasUnsafeHaPath(url)) {
        return sendGuardError(res, 400, 'Bad request')
      }
      void handleHaApi(req, res, pathname, hosts)
      return
    }

    if (hasUnsafeGeneralPath(url)) {
      return sendGuardError(res, 400, 'Bad request')
    }

    if (prefix === '/player-api') {
      if (queryIdx !== -1) {
        const query = url.slice(queryIdx + 1).split('#')[0]
        // eslint-disable-next-line no-control-regex
        if (query.length > 256 || /[\u0000-\u001f\u007f]/.test(query)) {
          return sendGuardError(res, 400, 'Bad request')
        }
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendGuardError(res, 405, 'Method not allowed', {}, { Allow: 'GET, HEAD' })
      }
    }

    if (prefix === '/api' && req.method === 'OPTIONS') {
      return sendGuardError(res, 405, 'Method not allowed', {}, { Allow: 'GET, POST, PUT, PATCH, DELETE, HEAD' })
    }

    next()
  }

  return {
    middleware,
    lane,
    getStateSnapshot: () => ({
      lane: lane.getStats(),
      activeJob: activeJob ? { jobId: activeJob.jobId, kind: activeJob.kind, state: activeJob.state } : null,
      rollbackCount: rollbackRecords.size,
      planCacheCount: planCache.size,
      statesCacheCount: statesCache.size,
      hasDiscoveryCache: discoveryCache !== null,
      writeLocked: writeLock !== null,
      activeDeleteSnapshot: activeDeleteSnapshot !== null,
    }),
    // Expose internal test helpers strictly for fixture unit tests without modifying production paths
    _test: {
      setActiveDeleteSnapshot: (snap: ActiveDeleteSnapshot | null) => {
        activeDeleteSnapshot = snap
      },
      recordClosedSummary: (summary: ClosedOpSummary) => {
        pruneClosedSummaries()
        closedSummaries.set(summary.opId, summary)
        markOpSpent(summary.opId)
      },
      invalidateCaches: invalidateDiscoveryAndPlans,
    },
  }
}

export const installUpgradeGuard = (server: ViteDevServer | PreviewServer) => {
  const httpServer = server.httpServer
  if (!httpServer) return
  const guardKey = Symbol.for('haWriteGuard.upgradeGuardInstalled')
  const tagged = httpServer as unknown as Record<symbol, boolean>
  if (tagged[guardKey]) return
  tagged[guardKey] = true

  const origEmit = httpServer.emit.bind(httpServer)
  httpServer.emit = ((event: string | symbol, ...args: unknown[]) => {
    if (event === 'upgrade') {
      const [req, socket] = args as [IncomingMessage, import('node:stream').Duplex]
      const hosts = allowedHostsFor(server)
      if (
        !isAllowedPeerAndHost(req, hosts) ||
        !checkOrigin(req, hosts, false) ||
        !isAllowedFetchSite(req, req.url ?? '')
      ) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
        socket.destroy()
        return true
      }
    }
    return origEmit(event, ...args)
  }) as typeof httpServer.emit
}

export const createPreviewGuardPlugin = (): Plugin => ({
  name: 'preview-proxy-guard',
  configurePreviewServer(server) {
    installUpgradeGuard(server)
    server.middlewares.use((req, res, next) => {
      const url = req.url ?? ''
      const queryIdx = url.indexOf('?')
      const pathname = (queryIdx === -1 ? url : url.slice(0, queryIdx)).split('#')[0]
      const hosts = allowedHostsFor(server)

      if (!isAllowedPeerAndHost(req, hosts) || !isAllowedFetchSite(req, url)) {
        return sendGuardError(res, 403, 'Forbidden')
      }
      if (isSensitivePath(url)) return sendGuardError(res, 403, 'Forbidden')

      const prefix = GUARDED_PREFIXES.find(p => url.startsWith(p))
      if (!prefix) return next()
      if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) {
        return sendGuardError(res, 404, 'Not found')
      }
      const writeRequiredOrigin =
        req.method === 'POST' || req.method === 'DELETE' || req.method === 'PUT' || req.method === 'PATCH'
      if (!checkOrigin(req, hosts, writeRequiredOrigin)) return sendGuardError(res, 403, 'Forbidden')
      if (hasUnsafeGeneralPath(url)) return sendGuardError(res, 400, 'Bad request')
      if (prefix === '/ha-api') {
        return sendGuardError(res, 404, 'Not found')
      }
      if (prefix === '/player-api' && req.method !== 'GET' && req.method !== 'HEAD') {
        return sendGuardError(res, 405, 'Method not allowed', {}, { Allow: 'GET, HEAD' })
      }
      if (prefix === '/api' && req.method === 'OPTIONS') {
        return sendGuardError(res, 405, 'Method not allowed', {}, { Allow: 'GET, POST, PUT, PATCH, DELETE, HEAD' })
      }
      next()
    })
  },
})

export const createHaWriteGuardPlugin = (
  options: Omit<HaGuardOptions, 'getAllowedHosts'>
): Plugin => ({
  name: 'ha-write-guard',
  enforce: 'pre',
  apply: 'serve',
  configureServer(server) {
    installUpgradeGuard(server)
    const runtime = createHaGuardRuntime({
      ...options,
      getAllowedHosts: () => allowedHostsFor(server),
    })
    server.middlewares.use(runtime.middleware)
  },
})
