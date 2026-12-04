/**
 * Show-window and write-guard logic (ADR-008 0.5, ADR-007 sections 2.2 and 6). Pure: every input
 * (the clock, HA's time zone, the `sun.sun` state, what is running) is passed in, and nothing here
 * calls Home Assistant. No Vue, no browser globals.
 *
 * Times of day are wall-clock values in the resolved zone; instants are computed with `Intl`, so
 * DST is handled by the platform tz database, not by a fixed offset.
 */
import type { InstallationSettings } from './installationSettings'
import { isValidTimeZone } from './installationSettings'

export interface HaStateLike {
  entity_id: string
  state: string
  attributes?: Record<string, unknown>
}

// ---------------------------------------------------------------------------------------------
// HA state readers
// ---------------------------------------------------------------------------------------------

export interface SunInfo {
  /** There is a `sun.sun` entity in the states. */
  present: boolean
  /** The entity is usable: not `unavailable`/`unknown`, and it has a parsable `next_setting`. */
  usable: boolean
  nextSetting: string | null
}

/** Read `sun.sun` from an HA `/states` array (passed in, never fetched here). */
export const readSun = (states: readonly HaStateLike[] | undefined): SunInfo => {
  const sun = states?.find(s => s.entity_id === 'sun.sun')
  if (!sun) return { present: false, usable: false, nextSetting: null }
  const raw = sun.attributes?.next_setting
  const nextSetting = typeof raw === 'string' && !Number.isNaN(Date.parse(raw)) ? raw : null
  const available = sun.state !== 'unavailable' && sun.state !== 'unknown'
  return { present: true, usable: available && nextSetting !== null, nextSetting: available ? nextSetting : null }
}

/**
 * Whether a script or automation is running right now. An `automation.*` entity is `on` whenever it is
 * enabled, so for automations only a running instance (`attributes.current > 0`) counts. A `script.*`
 * entity is running when it is `on` or has a running instance. Any other domain is not a runner.
 */
export const isRunningState = (state: HaStateLike | undefined): boolean => {
  if (!state) return false
  const instances = Number(state.attributes?.current) > 0
  if (state.entity_id.startsWith('automation.')) return instances
  if (state.entity_id.startsWith('script.')) return state.state === 'on' || instances
  return false
}

// ---------------------------------------------------------------------------------------------
// Time zone arithmetic
// ---------------------------------------------------------------------------------------------

interface Wall { y: number; m: number; d: number; sod: number }

const formatters = new Map<string, Intl.DateTimeFormat>()

const formatterFor = (zone: string): Intl.DateTimeFormat => {
  let f = formatters.get(zone)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, hourCycle: 'h23',
      year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
    })
    formatters.set(zone, f)
  }
  return f
}

/** Wall-clock fields of an instant in `zone`. */
const wallOf = (ms: number, zone: string): Wall => {
  const p: Record<string, number> = {}
  for (const part of formatterFor(zone).formatToParts(new Date(ms))) {
    if (part.type !== 'literal') p[part.type] = Number(part.value)
  }
  return { y: p.year, m: p.month, d: p.day, sod: (p.hour % 24) * 3600 + p.minute * 60 + p.second }
}

/** `Date.UTC` of the wall fields read as if they were UTC. `sod` may overflow a day. */
const wallAsUtc = (w: Wall): number => Date.UTC(w.y, w.m - 1, w.d, 0, 0, w.sod)

/** Offset of `zone` from UTC at an instant, in ms. */
const offsetAt = (ms: number, zone: string): number => {
  const whole = ms - (((ms % 1000) + 1000) % 1000)
  return wallAsUtc(wallOf(whole, zone)) - whole
}

/**
 * The instant at which `zone` shows this wall time. In a DST gap (a time that does not exist) the
 * result is the instant the wall clock would have shown it with the old offset; in an overlap it is
 * the earlier of the two. Neither happens in the evening hours this module is used for.
 */
export const wallToInstant = (w: Wall, zone: string): number => {
  const guess = wallAsUtc(w)
  const first = offsetAt(guess, zone)
  let t = guess - first
  const second = offsetAt(t, zone)
  if (second !== first) t = guess - second
  return t
}

const addDays = (w: Wall, days: number): Wall => {
  const d = new Date(Date.UTC(w.y, w.m - 1, w.d + days))
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), sod: w.sod }
}

export const timeToSeconds = (time: string): number => {
  const [h, m, s] = time.split(':').map(Number)
  return h * 3600 + m * 60 + s
}

// ---------------------------------------------------------------------------------------------
// Zone resolution (ADR-008 0.5)
// ---------------------------------------------------------------------------------------------

export type TimeDrift = 'none' | 'mismatch' | 'unknown'

export interface ResolvedZone {
  /** The zone the window is computed in, or `null` when it is unknown. */
  zone: string | null
  source: 'ha' | 'explicit'
  /** What the settings say: `ha` or an IANA name. */
  configuredZone: string
  /** Home Assistant's own zone (a validated IANA name), or `null` when it could not be read. */
  haZone: string | null
  /**
   * Whether writing a time (`before`, `at`) is safe. `ha`: `none` when HA's zone is known, else
   * `unknown`. Explicit: `none` only when HA's zone is known and equal; `mismatch` when it differs
   * (blocking drift, 409); `unknown` when HA's zone could not be read (fail closed, 503).
   */
  timeDrift: TimeDrift
}

export const resolveZone = (settings: InstallationSettings, haTimeZone?: string | null): ResolvedZone => {
  const haZone = typeof haTimeZone === 'string' && isValidTimeZone(haTimeZone) ? haTimeZone : null
  const configuredZone = settings.timeZone
  if (configuredZone === 'ha') {
    return { zone: haZone, source: 'ha', configuredZone, haZone, timeDrift: haZone ? 'none' : 'unknown' }
  }
  // A different name for the same zone (an alias of the canonical IANA name) is a
  // mismatch too: it fails closed and the message names both zones.
  const timeDrift: TimeDrift = !haZone ? 'unknown' : haZone.toLowerCase() === configuredZone.toLowerCase() ? 'none' : 'mismatch'
  return { zone: configuredZone, source: 'explicit', configuredZone, haZone, timeDrift }
}

// ---------------------------------------------------------------------------------------------
// Window math
// ---------------------------------------------------------------------------------------------

/** `none`: no show tonight (a sunset start at or after the end, or an offset that leaves the day). */
export type WindowStatus = 'before' | 'inside' | 'after' | 'none' | 'unknown'

export interface ShowWindow {
  status: WindowStatus
  /** Start is known (`clock`, or `sunset` with a usable `sun.sun`). */
  startKnown: boolean
  /** The start came from a sunset estimate (the page labels it "about"). */
  startApproximate: boolean
  /** Start, end and guard start as instants (ms since epoch), for the window the status refers to. */
  startMs?: number
  endMs?: number
  guardStartMs?: number
  /** `end - start` on the clock; `+24 h` when the window crosses midnight. */
  windowSeconds?: number
  /** `windowSeconds`, or `0` when there is no show tonight. */
  budgetSeconds?: number
  /** Only a `clock` start after the end is an overnight show. A `sunset` start never crosses midnight. */
  crossesMidnight: boolean
  /**
   * No show tonight (status `none`, budget 0, guard inactive): a `sunset` start at or after the end, a
   * sunset offset that moves the start outside today, or an empty clock window.
   */
  noShowTonight: boolean
  /** The start is within 30 minutes of the end (a full song may not fit). */
  startNearEnd: boolean
  /**
   * The write guard is active: now is in `[start - guardLeadMinutes, end]` (the wrap logic applies to
   * a midnight-crossing window). `null` when it cannot be decided from the start (start unknown).
   */
  guardActive: boolean | null
  /** Start unknown and local time is still before today's end (the guard treats this as active). */
  unknownStartBeforeEnd: boolean
  /** Why the window is unknown, or notable. */
  notes: string[]
}

export interface WindowInput {
  now: Date | number
  /** The resolved zone, or `null` when unknown. */
  zone: string | null
  /** `sun.sun` `attributes.next_setting` (ISO string), already read from HA states. */
  sunNextSetting?: string | null
}

const UNKNOWN_WINDOW: ShowWindow = {
  status: 'unknown',
  startKnown: false,
  startApproximate: false,
  crossesMidnight: false,
  noShowTonight: false,
  startNearEnd: false,
  guardActive: null,
  unknownStartBeforeEnd: false,
  notes: [],
}

export const computeShowWindow = (settings: InstallationSettings, input: WindowInput): ShowWindow => {
  const nowMs = typeof input.now === 'number' ? input.now : input.now.getTime()
  const zone = input.zone
  if (!zone) return { ...UNKNOWN_WINDOW, notes: ['time zone unknown'] }

  const sw = settings.showWindow
  const endSod = timeToSeconds(sw.end)
  const leadMs = sw.guardLeadMinutes * 60_000
  const today = wallOf(nowMs, zone)

  // Seconds into the day at which the show starts today, in the zone. Offsets are applied to the sunset's own
  // time of day; see the no-show rule below for an offset that leaves the day.
  let startSod: number | null
  let sunsetLeavesDay = false
  const notes: string[] = []
  if (sw.start.mode === 'clock') {
    startSod = timeToSeconds(sw.start.time)
  } else if (input.sunNextSetting && !Number.isNaN(Date.parse(input.sunNextSetting))) {
    const raw = wallOf(Date.parse(input.sunNextSetting), zone).sod + sw.start.offsetMinutes * 60
    // A sunset plus offset before 00:00 or at/after 24:00 is not a start on today's date. There is no
    // overnight show from a sunset start (use a clock start for that), so it is "no show tonight" too.
    sunsetLeavesDay = raw < 0 || raw >= 86400
    startSod = sunsetLeavesDay ? null : raw
  } else {
    startSod = null
  }
  const startApproximate = sw.start.mode === 'sunset'

  if (startSod === null && !sunsetLeavesDay) {
    const endToday = wallToInstant({ ...today, sod: endSod }, zone)
    notes.push('window start unknown (no sun entity)')
    return {
      ...UNKNOWN_WINDOW,
      startApproximate,
      endMs: endToday,
      unknownStartBeforeEnd: nowMs < endToday,
      notes,
    }
  }

  // No show tonight (orchestrator decision): a sunset start at or after the end (checked before any wrap),
  // or a sunset offset that leaves the day. A `clock` start equal to the end is also an empty window (the
  // settings validator refuses it; this keeps the math safe for a hand-built object).
  const clockEmpty = sw.start.mode === 'clock' && startSod === endSod
  if (sunsetLeavesDay || clockEmpty || (sw.start.mode === 'sunset' && startSod !== null && startSod >= endSod)) {
    notes.push(
      sunsetLeavesDay
        ? 'no show tonight (the sunset offset moves the start outside today)'
        : clockEmpty
          ? 'no show tonight (start equals end)'
          : 'no show tonight (the start is at or after the end)'
    )
    return {
      status: 'none',
      startKnown: true,
      startApproximate,
      endMs: wallToInstant({ ...today, sod: endSod }, zone),
      windowSeconds: 0,
      budgetSeconds: 0,
      crossesMidnight: false,
      noShowTonight: true,
      startNearEnd: false,
      guardActive: false,
      unknownStartBeforeEnd: false,
      notes,
    }
  }

  const begin = startSod as number
  // Only a clock start after the end is an overnight show (17:00 to 01:00).
  const crossesMidnight = begin > endSod

  const windowFor = (k: number) => ({
    startMs: wallToInstant(addDays({ ...today, sod: begin }, k), zone),
    endMs: wallToInstant(addDays({ ...today, sod: endSod }, k + (crossesMidnight ? 1 : 0)), zone),
  })
  const previous = windowFor(-1)
  const current = windowFor(0)
  const next = windowFor(1)

  const within = (w: { startMs: number; endMs: number }, lead = 0) => nowMs >= w.startMs - lead && nowMs <= w.endMs
  const insideWindow = (w: { startMs: number; endMs: number }) => nowMs >= w.startMs && nowMs < w.endMs
  // `next` matters when the start is just after midnight: at 23:55 the lead already covers a 00:05 start.
  const guardActive = within(previous, leadMs) || within(current, leadMs) || within(next, leadMs)

  let status: WindowStatus
  let shown = current
  if (insideWindow(previous)) {
    status = 'inside'
    shown = previous
  } else if (insideWindow(current)) {
    status = 'inside'
  } else if (nowMs < current.startMs) {
    status = 'before'
  } else {
    status = 'after'
  }

  const windowSeconds = Math.round((shown.endMs - shown.startMs) / 1000)
  const startNearEnd = !crossesMidnight && shown.endMs - shown.startMs > 0 && shown.endMs - shown.startMs < 30 * 60_000

  return {
    status,
    startKnown: true,
    startApproximate,
    startMs: shown.startMs,
    endMs: shown.endMs,
    guardStartMs: shown.startMs - leadMs,
    windowSeconds,
    budgetSeconds: windowSeconds,
    crossesMidnight,
    noShowTonight: false,
    startNearEnd,
    guardActive,
    unknownStartBeforeEnd: false,
    notes,
  }
}
/**
 * The loop write is refused in v1 when the window is an overnight clock window (ADR-008 0.6) or the
 * start needs a sun entity that is not there. "No show tonight" is not a refusal: the loop is simply idle.
 */
export const loopWriteRefusal = (settings: InstallationSettings, window: ShowWindow, sun: SunInfo): string | null => {
  if (window.crossesMidnight) return 'the show window crosses midnight; the loop write is refused in v1'
  if (settings.showWindow.start.mode === 'sunset' && !sun.present) {
    return 'the start is sunset but this installation has no sun entity; use a clock start'
  }
  return null
}

// ---------------------------------------------------------------------------------------------
// Write guard decision (ADR-007 G7 and D4, N1, N3, R4)
// ---------------------------------------------------------------------------------------------

export type GuardKind =
  | 'write'      // an in-place or new script/automation write
  | 'timeWrite'  // a write that computes a time of day (loop, off automation)
  | 'fanout'     // a job that fans out reads (plan, delete proof, delete bundle)
  | 'delete'
  | 'restore'    // manual restore

export type GuardReasonCode =
  | 'ha-unreachable'
  | 'loop-unresolved'
  | 'loop-running'
  | 'script-running'
  | 'zone-unknown'
  | 'time-zone-mismatch'
  | 'time-zone-unverified'
  | 'window-fanout'
  | 'window-hard'
  | 'window-ack-required'
  | 'window-active-acknowledged'

export interface GuardReason {
  code: GuardReasonCode
  message: string
}

export interface GuardInput {
  kind: GuardKind
  window: ShowWindow
  /** `GET /states` (fresh) succeeded. */
  haReachable: boolean
  loop: { resolved: boolean; running: boolean }
  /** Ids of scripts in scope that are running (see `isRunningState`). */
  runningScripts: readonly string[]
  /** The resolved zone (`resolveZone`). Only read for `timeWrite`; without it a time write is unverified. */
  zone?: ResolvedZone
  /** The user ticked the unchecked-by-default window box (`X-Designer-Window-Ack`). */
  windowAck?: boolean
}

export interface GuardResult {
  /** `blocked`: cannot proceed. `ack-required`: proceeds only with the window acknowledgement. */
  outcome: 'allow' | 'ack-required' | 'blocked'
  reasons: GuardReason[]
}

const reason = (code: GuardReasonCode, message: string): GuardReason => ({ code, message })

/**
 * Decide whether a write may proceed. Hard blocks (HA unreachable, loop unresolved or running, a
 * running show script, a time-zone mismatch on a time write, an unknown zone) have no override. In
 * the show window (or with an unknown start while local time is before the end) an ordinary write
 * needs the acknowledgement; delete and manual restore are hard-blocked there, and fan-out jobs are
 * refused there with no checkbox.
 */
export const evaluateWriteGuard = (input: GuardInput): GuardResult => {
  const blocks: GuardReason[] = []

  if (!input.haReachable) blocks.push(reason('ha-unreachable', 'Home Assistant could not be reached'))
  if (!input.loop.resolved) blocks.push(reason('loop-unresolved', 'the playlist loop could not be resolved'))
  else if (input.loop.running) blocks.push(reason('loop-running', 'the playlist loop is running'))
  if (input.runningScripts.length > 0) blocks.push(reason('script-running', 'a show script is running'))

  if (input.kind === 'timeWrite') {
    const z = input.zone
    if (z?.timeDrift === 'mismatch') {
      blocks.push(reason(
        'time-zone-mismatch',
        `the configured time zone "${z.configuredZone}" differs from Home Assistant's "${z.haZone}"; ` +
          'the automation clock is Home Assistant local time, so set timeZone to "ha" or to that exact name'
      ))
    } else if (z?.timeDrift !== 'none') {
      const configured = z ? ` (configured: "${z.configuredZone}")` : ''
      blocks.push(reason('time-zone-unverified', `Home Assistant's time zone could not be verified${configured}`))
    }
  }

  if (input.window.status === 'unknown' && !input.window.startKnown && input.window.endMs === undefined) {
    blocks.push(reason('zone-unknown', 'the show window is unknown (time zone not resolved)'))
  }

  if (blocks.length > 0) return { outcome: 'blocked', reasons: blocks }

  const windowActive = input.window.guardActive === true || input.window.unknownStartBeforeEnd
  if (!windowActive) return { outcome: 'allow', reasons: [] }

  switch (input.kind) {
    case 'fanout':
      return { outcome: 'blocked', reasons: [reason('window-fanout', 'fan-out jobs are not allowed in the show window')] }
    case 'delete':
    case 'restore':
      return { outcome: 'blocked', reasons: [reason('window-hard', 'not allowed in the show window')] }
    default:
      return input.windowAck
        ? { outcome: 'allow', reasons: [reason('window-active-acknowledged', 'inside the show window, acknowledged')] }
        : { outcome: 'ack-required', reasons: [reason('window-ack-required', 'inside the show window: acknowledgement required')] }
  }
}
