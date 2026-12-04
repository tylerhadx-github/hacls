/**
 * Per-installation settings (ADR-008 section 0): the show window, time zone, MQTT topic, loop and
 * off automation identity, index helper, song gap, player URL and script prefix.
 *
 * Pure module: no Vue, no browser globals, no Node imports. `vite.config.ts` (Node) and the app
 * (browser) both import it, so they cannot disagree. Nothing here names this house; the house values
 * live in `frontend/installation.example.json` (and an optional git-ignored `installation.local.json`).
 *
 * Validation messages carry the key path and the broken rule only, never the offending value, so a
 * pasted secret or URL does not end up in a terminal or a log.
 */

export type SongDeleteMode = 'off' | 'scratch' | 'on'

export type ShowStart =
  | { mode: 'sunset'; offsetMinutes: number }
  | { mode: 'clock'; time: string }

export interface AutomationRef {
  /** The automation config id. Wins over the alias. May be empty when the alias is used. */
  id: string
  alias: string
}

export interface InstallationSettings {
  version: 1
  showWindow: {
    start: ShowStart
    /** Fixed clock time, HH:MM:SS, in the installation time zone. */
    end: string
    guardLeadMinutes: number
  }
  /** `ha` (HA's own zone, from its config) or an IANA name. */
  timeZone: string
  mqtt: { playTopic: string }
  playlistLoop: AutomationRef
  playlistIndexEntity: string
  /** Optional. Omit to disable the off-time features. */
  offAutomation?: AutomationRef
  gapSeconds: number
  /** Read-only catalog calls only. Always `""` in a build. */
  playerBaseUrl: string
  scriptPrefix: string
  songDelete: SongDeleteMode
}

/** Reserved by the designer for scratch objects; stays a constant (ADR-008 0.2). */
export const SCRATCH_PREFIX = 'tmp_designer_'

export const PATTERNS = {
  /** HH:MM:SS, 00:00:00 to 23:59:59. `24:00:00` is rejected. */
  time: /^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/,
  scriptObjectId: /^[a-z0-9_]{1,80}$/,
  automationConfigId: /^[A-Za-z0-9_-]{1,80}$/,
  songId: /^[a-z0-9_]{1,64}$/,
  playTopic: /^[A-Za-z0-9_\-/]{1,128}$/,
  indexEntity: /^input_number\.[a-z0-9_]{1,64}$/,
  scriptPrefix: /^[a-z][a-z0-9_]{2,22}_$/,
} as const

/** Generic defaults for keys a file leaves out. Nothing that identifies an installation belongs here. */
export const DEFAULTS = {
  version: 1,
  guardLeadMinutes: 15,
  timeZone: 'ha',
  gapSeconds: 5,
  playerBaseUrl: '',
  scriptPrefix: 'light_show_',
  songDelete: 'off',
  sunsetOffsetMinutes: 0,
} as const

/** A valid script prefix: the pattern, and neither it nor the scratch prefix is a prefix of the other. */
export const isValidScriptPrefix = (prefix: string): boolean =>
  PATTERNS.scriptPrefix.test(prefix) && !SCRATCH_PREFIX.startsWith(prefix) && !prefix.startsWith(SCRATCH_PREFIX)

const FORBIDDEN_KEYS = ['__proto__', 'constructor', 'prototype']
const SECRET_KEY = /token|password|passwd|secret|credential|api[_-]?key|(^|[^a-z])key([^a-z]|$)/i
const MAX_SCAN_DEPTH = 8

const own = (obj: object, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key)

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

// ---------------------------------------------------------------------------------------------
// Private-host rule (shared by playerBaseUrl, PLAYER_URL and HA_URL)
// ---------------------------------------------------------------------------------------------

// A dotted-quad octet: 0 or 1 to 255 digits without a leading zero (`010.0.0.1` is octal to some parsers).
const OCTET = '(0|[1-9]\\d{0,2})'
const IPV4 = new RegExp(`^${OCTET}\\.${OCTET}\\.${OCTET}\\.${OCTET}$`)

const isPrivateIpv4 = (host: string): boolean => {
  const match = IPV4.exec(host)
  if (!match) return false
  const [a, b, c, d] = match.slice(1).map(Number)
  if ([a, b, c, d].some(octet => octet > 255)) return false
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)
}

/** True for a literal IPv4 address (so callers know no DNS lookup is needed). */
export const isIpv4Literal = (host: string): boolean => IPV4.test(host)

/** Loopback, RFC1918 or mDNS `.local` hosts only, so a proxy cannot be aimed at the internet. */
export const isPrivateHost = (hostname: string): boolean => {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (host === 'localhost' || host === '::1') return true
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)*\.local$/.test(host)) return true
  return isPrivateIpv4(host)
}

/** True when an address returned by DNS is private or loopback (IPv4 only, plus `::1`). */
export const isPrivateAddress = (address: string): boolean => {
  const a = address.replace(/^\[|\]$/g, '').toLowerCase()
  if (a === '::1') return true
  const mapped = new RegExp(`^::ffff:(${OCTET}(?:\\.${OCTET}){3})$`).exec(a)
  return isPrivateIpv4(mapped ? mapped[1] : a)
}

export type PlayerUrlResult =
  | { ok: true; value: string; hostname: string }
  | { ok: false; error: string }

/**
 * One validator for `playerBaseUrl` and the `PLAYER_URL` override: http(s), no credentials, no query,
 * no hash, path `/` or empty, private or loopback host. The value is returned as a bare origin
 * (no trailing slash). A hostname that is not a literal address still has to resolve to private
 * addresses only; that needs DNS, so the Node caller checks it (`isPrivateAddress`).
 */
export const validatePlayerUrl = (value: unknown): PlayerUrlResult => {
  if (typeof value !== 'string' || value === '' || value !== value.trim()) {
    return { ok: false, error: 'must be a non-empty URL without surrounding spaces' }
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return { ok: false, error: 'must not contain control characters' }
  if (value.includes('?') || value.includes('#')) return { ok: false, error: 'must not contain a query or a hash' }
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return { ok: false, error: 'must be a valid http(s) URL' }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, error: 'must use http or https' }
  if (url.username || url.password) return { ok: false, error: 'must not contain credentials' }
  if (url.pathname !== '/' && url.pathname !== '') return { ok: false, error: 'must not have a path' }
  if (url.port === '0') return { ok: false, error: 'must not use port 0' }
  if (!isPrivateHost(url.hostname)) return { ok: false, error: 'must be a private or loopback host' }
  return { ok: true, value: url.origin, hostname: url.hostname }
}

// ---------------------------------------------------------------------------------------------
// Merge
// ---------------------------------------------------------------------------------------------

export type SettingsSource = 'example' | 'local'

/** Forbidden or secret-looking keys at any depth. Own keys only. */
const scanKeys = (value: unknown, path: string, errors: string[], depth = 0): void => {
  if (depth > MAX_SCAN_DEPTH) {
    errors.push(`${path || '(root)'}: nested too deeply`)
    return
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => scanKeys(item, `${path}[${i}]`, errors, depth + 1))
    return
  }
  if (!isPlainObject(value)) return
  for (const key of Object.keys(value)) {
    const here = path ? `${path}.${key}` : key
    if (FORBIDDEN_KEYS.includes(key)) errors.push(`${here}: key is not allowed`)
    else if (SECRET_KEY.test(key)) errors.push(`${here}: settings must not hold secrets (key looks like a secret)`)
    scanKeys(value[key], here, errors, depth + 1)
  }
}

/** Sections a local file replaces as a whole, never field by field (see `mergeInstallation`). */
const WHOLE_SECTIONS = ['playlistLoop', 'offAutomation']

/**
 * Merge per top-level section, local wins. `playlistLoop` and `offAutomation` are identities: when the
 * local file has one it replaces the example's object entirely, so another installation's alias is
 * never combined with this house's id (an `id`-only local loop has no alias). Any other object section
 * is merged one level deep, and a value inside it is replaced whole (so a local `showWindow.start`
 * replaces the example's start). Own properties only; forbidden keys are skipped, never assigned, so a
 * settings file cannot reach a prototype.
 */
export const mergeInstallation = (
  base: Record<string, unknown>,
  local: Record<string, unknown> | undefined
): { merged: Record<string, unknown>; sources: Record<string, SettingsSource> } => {
  const merged: Record<string, unknown> = {}
  const sources: Record<string, SettingsSource> = {}
  const put = (target: Record<string, unknown>, key: string, value: unknown) => {
    if (FORBIDDEN_KEYS.includes(key)) return
    Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
  }
  for (const key of Object.keys(base)) {
    if (FORBIDDEN_KEYS.includes(key)) continue
    put(merged, key, base[key])
    sources[key] = 'example'
  }
  if (local) {
    for (const key of Object.keys(local)) {
      if (FORBIDDEN_KEYS.includes(key)) continue
      const from = local[key]
      const into = own(merged, key) ? merged[key] : undefined
      if (!WHOLE_SECTIONS.includes(key) && isPlainObject(from) && isPlainObject(into)) {
        const section: Record<string, unknown> = {}
        for (const k of Object.keys(into)) put(section, k, into[k])
        for (const k of Object.keys(from)) put(section, k, from[k])
        put(merged, key, section)
      } else {
        put(merged, key, from)
      }
      sources[key] = 'local'
    }
  }
  return { merged, sources }
}

// ---------------------------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------------------------

export type InstallationValidation =
  | { ok: true; settings: InstallationSettings }
  | { ok: false; errors: string[] }

const isInt = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max

/** True for an IANA zone name this runtime accepts. */
export const isValidTimeZone = (zone: string): boolean => {
  if (!/^[A-Za-z0-9_+\-/]{1,64}$/.test(zone)) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone })
    return true
  } catch {
    return false
  }
}

/** Validate and normalize a merged settings object. Defaults fill only absent keys. */
export const validateInstallation = (raw: unknown): InstallationValidation => {
  const errors: string[] = []
  const fail = (path: string, message: string) => { errors.push(`${path}: ${message}`) }

  if (!isPlainObject(raw)) return { ok: false, errors: ['(root): must be a JSON object'] }
  scanKeys(raw, '', errors)
  if (errors.length > 0) return { ok: false, errors }

  const checkKeys = (obj: Record<string, unknown>, allowed: string[], path: string) => {
    for (const key of Object.keys(obj)) {
      if (!allowed.includes(key)) fail(path ? `${path}.${key}` : key, 'unknown key')
    }
  }
  const section = (
    parent: Record<string, unknown>,
    key: string,
    required: boolean,
    path = key
  ): Record<string, unknown> | undefined => {
    if (!own(parent, key)) {
      if (required) fail(path, 'is required')
      return undefined
    }
    const value = parent[key]
    if (!isPlainObject(value)) {
      fail(path, 'must be an object')
      return undefined
    }
    return value
  }
  const str = (obj: Record<string, unknown>, key: string, path: string, pattern: RegExp, required = true): string | undefined => {
    if (!own(obj, key)) {
      if (required) fail(path, 'is required')
      return undefined
    }
    const value = obj[key]
    if (typeof value !== 'string' || !pattern.test(value)) {
      fail(path, `does not match ${pattern.source}`)
      return undefined
    }
    return value
  }
  const intKey = (obj: Record<string, unknown>, key: string, path: string, min: number, max: number, fallback: number): number => {
    if (!own(obj, key)) return fallback
    if (!isInt(obj[key], min, max)) {
      fail(path, `must be an integer from ${min} to ${max}`)
      return fallback
    }
    return obj[key] as number
  }

  checkKeys(raw, [
    'version', 'showWindow', 'timeZone', 'mqtt', 'playlistLoop', 'playlistIndexEntity',
    'offAutomation', 'gapSeconds', 'playerBaseUrl', 'scriptPrefix', 'songDelete',
  ], '')

  if (own(raw, 'version') && raw.version !== 1) fail('version', 'must be 1')

  // showWindow
  let start: ShowStart = { mode: 'sunset', offsetMinutes: DEFAULTS.sunsetOffsetMinutes }
  let end = ''
  let guardLeadMinutes: number = DEFAULTS.guardLeadMinutes
  const sw = section(raw, 'showWindow', true)
  if (sw) {
    checkKeys(sw, ['start', 'end', 'guardLeadMinutes'], 'showWindow')
    const st = section(sw, 'start', true, 'showWindow.start')
    if (st) {
      const mode = own(st, 'mode') ? st.mode : undefined
      if (mode === 'sunset') {
        checkKeys(st, ['mode', 'offsetMinutes'], 'showWindow.start')
        start = {
          mode: 'sunset',
          offsetMinutes: intKey(st, 'offsetMinutes', 'showWindow.start.offsetMinutes', -180, 180, DEFAULTS.sunsetOffsetMinutes),
        }
      } else if (mode === 'clock') {
        checkKeys(st, ['mode', 'time'], 'showWindow.start')
        const time = str(st, 'time', 'showWindow.start.time', PATTERNS.time)
        start = { mode: 'clock', time: time ?? '' }
      } else {
        fail('showWindow.start.mode', 'must be "sunset" or "clock"')
      }
    }
    end = str(sw, 'end', 'showWindow.end', PATTERNS.time) ?? ''
    // A clock start after the end is an overnight show (17:00 to 01:00). Equal times are ambiguous
    // (an empty window or 24 hours), so they are refused.
    if (start.mode === 'clock' && start.time !== '' && end !== '' && start.time === end) {
      fail('showWindow.end', 'must differ from showWindow.start.time (equal start and end is ambiguous; a later end than start is a same-day show, an earlier one is an overnight show)')
    }
    guardLeadMinutes = intKey(sw, 'guardLeadMinutes', 'showWindow.guardLeadMinutes', 0, 120, DEFAULTS.guardLeadMinutes)
  }

  // timeZone
  let timeZone: string = DEFAULTS.timeZone
  if (own(raw, 'timeZone')) {
    const tz = raw.timeZone
    if (typeof tz !== 'string' || (tz !== 'ha' && !isValidTimeZone(tz))) fail('timeZone', 'must be "ha" or an IANA time zone name')
    else timeZone = tz
  }

  // mqtt
  let playTopic = ''
  const mqtt = section(raw, 'mqtt', true)
  if (mqtt) {
    checkKeys(mqtt, ['playTopic'], 'mqtt')
    playTopic = str(mqtt, 'playTopic', 'mqtt.playTopic', PATTERNS.playTopic) ?? ''
  }

  // automation references
  const automationRef = (parent: Record<string, unknown>, key: string, required: boolean): AutomationRef | undefined => {
    const obj = section(parent, key, required)
    if (!obj) return undefined
    checkKeys(obj, ['id', 'alias'], key)
    let id = ''
    let alias = ''
    if (own(obj, 'id')) {
      if (typeof obj.id === 'string' && (obj.id === '' || PATTERNS.automationConfigId.test(obj.id))) id = obj.id
      else fail(`${key}.id`, `must be empty or match ${PATTERNS.automationConfigId.source}`)
    }
    if (own(obj, 'alias')) {
      // eslint-disable-next-line no-control-regex
      if (typeof obj.alias === 'string' && obj.alias.length <= 64 && !/[\u0000-\u001f\u007f]/.test(obj.alias)
        && (obj.alias === '' || obj.alias.trim() !== '')) alias = obj.alias
      else fail(`${key}.alias`, 'must be printable text of at most 64 characters, not only spaces')
    }
    return { id, alias }
  }
  const playlistLoop = automationRef(raw, 'playlistLoop', true)
  if (playlistLoop && playlistLoop.id === '' && playlistLoop.alias === '' && errors.every(e => !e.startsWith('playlistLoop'))) {
    fail('playlistLoop', 'needs an id or an alias')
  }
  let offAutomation = automationRef(raw, 'offAutomation', false)
  // Both empty means "not configured" (ADR-008 0.2: omit to disable).
  if (offAutomation && offAutomation.id === '' && offAutomation.alias === '') offAutomation = undefined

  const playlistIndexEntity = str(raw, 'playlistIndexEntity', 'playlistIndexEntity', PATTERNS.indexEntity) ?? ''
  const gapSeconds = intKey(raw, 'gapSeconds', 'gapSeconds', 0, 60, DEFAULTS.gapSeconds)

  // playerBaseUrl
  let playerBaseUrl: string = DEFAULTS.playerBaseUrl
  if (own(raw, 'playerBaseUrl') && raw.playerBaseUrl !== '') {
    const result = validatePlayerUrl(raw.playerBaseUrl)
    if (result.ok) playerBaseUrl = result.value
    else fail('playerBaseUrl', result.error)
  }

  // scriptPrefix
  let scriptPrefix: string = DEFAULTS.scriptPrefix
  if (own(raw, 'scriptPrefix')) {
    const p = str(raw, 'scriptPrefix', 'scriptPrefix', PATTERNS.scriptPrefix)
    if (p !== undefined) {
      if (SCRATCH_PREFIX.startsWith(p) || p.startsWith(SCRATCH_PREFIX)) {
        fail('scriptPrefix', `and ${SCRATCH_PREFIX} must not be a prefix of each other`)
      } else scriptPrefix = p
    }
  }

  // songDelete
  let songDelete: SongDeleteMode = DEFAULTS.songDelete
  if (own(raw, 'songDelete')) {
    const v = raw.songDelete
    if (v === 'off' || v === 'scratch' || v === 'on') songDelete = v
    else fail('songDelete', 'must be "off", "scratch" or "on"')
  }

  if (errors.length > 0) return { ok: false, errors }

  const settings: InstallationSettings = {
    version: 1,
    showWindow: { start, end, guardLeadMinutes },
    timeZone,
    mqtt: { playTopic },
    playlistLoop: playlistLoop as AutomationRef,
    playlistIndexEntity,
    ...(offAutomation ? { offAutomation } : {}),
    gapSeconds,
    playerBaseUrl,
    scriptPrefix,
    songDelete,
  }
  return { ok: true, settings }
}

export type BuildInstallationResult =
  | { ok: true; settings: InstallationSettings; sources: Record<string, SettingsSource> }
  | { ok: false; errors: string[] }

/** Merge the example with an optional local override, then validate. Inputs are parsed JSON. */
export const buildInstallation = (example: unknown, local?: unknown): BuildInstallationResult => {
  const errors: string[] = []
  if (!isPlainObject(example)) return { ok: false, errors: ['installation.example.json: must be a JSON object'] }
  const exampleErrors: string[] = []
  scanKeys(example, '', exampleErrors)
  exampleErrors.forEach(e => errors.push(`installation.example.json: ${e}`))
  if (local !== undefined) {
    if (!isPlainObject(local)) errors.push('installation.local.json: must be a JSON object')
    else {
      const localErrors: string[] = []
      scanKeys(local, '', localErrors)
      localErrors.forEach(e => errors.push(`installation.local.json: ${e}`))
    }
  }
  if (errors.length > 0) return { ok: false, errors }

  const { merged, sources } = mergeInstallation(example, isPlainObject(local) ? local : undefined)
  const result = validateInstallation(merged)
  if (!result.ok) return result
  return { ok: true, settings: result.settings, sources }
}

/**
 * What a build may inline (ADR-008 0.1, ADR-007 section 7): `playerBaseUrl` is `""` and `songDelete`
 * is `off`, whatever the files say.
 */
export const forBuild = (settings: InstallationSettings): InstallationSettings => ({
  ...settings,
  playerBaseUrl: '',
  songDelete: 'off',
})

// ---------------------------------------------------------------------------------------------
// Generators (values come only from the validated object)
// ---------------------------------------------------------------------------------------------

const pad2 = (n: number) => String(n).padStart(2, '0')

/** `-00:30:00` / `+01:00:00`. */
export const formatSunOffset = (offsetMinutes: number): string => {
  const abs = Math.abs(offsetMinutes)
  return `${offsetMinutes < 0 ? '-' : '+'}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}:00`
}

/** The loop's start trigger (ADR-008 0.6). The `offset` key is omitted when it is 0. */
export const generateStartTrigger = (settings: InstallationSettings): Record<string, unknown> => {
  const start = settings.showWindow.start
  if (start.mode === 'clock') return { trigger: 'time', at: start.time }
  return start.offsetMinutes === 0
    ? { trigger: 'sun', event: 'sunset' }
    : { trigger: 'sun', event: 'sunset', offset: formatSunOffset(start.offsetMinutes) }
}

/** Every `time ... before` condition the loop carries is generated from the end time. */
export const generateEndCondition = (settings: InstallationSettings): Record<string, unknown> => ({
  condition: 'time',
  before: settings.showWindow.end,
})

/** The off automation's only generated part: its trigger. */
export const generateOffTrigger = (settings: InstallationSettings): Record<string, unknown> => ({
  trigger: 'time',
  at: settings.showWindow.end,
})

/** Short human text such as `sunset to <end time>`, for copy that would otherwise name a time. */
export const describeShowWindow = (settings: InstallationSettings): string => {
  const start = settings.showWindow.start
  const from = start.mode === 'clock'
    ? start.time
    : start.offsetMinutes === 0
      ? 'sunset'
      : `sunset ${start.offsetMinutes > 0 ? '+' : '-'}${Math.abs(start.offsetMinutes)} min`
  return `${from} to ${settings.showWindow.end}`
}
