/**
 * Shared synthetic songs and rig for `bandrouting.checks.ts` (per-light band routing of Pulse Lock). Not a check by
 * itself. Pure and deterministic: no audio, no network, no Home Assistant.
 *
 * A song (`makeSong(bpm)`): 4/4, four energy plateaus. Bass onsets sit on beats 1 and 3 of every bar; high onsets sit on
 * every eighth note. Where the two coincide (beats 1 and 3) there is one combined onset, the way a kick and a hi-hat
 * landing together come out of a detector. Each onset carries the analyzer's band fields, so the band extractor can
 * tell them apart. Onsets have a small deterministic jitter (+-6 ms).
 *   - `SONG_120` (120 BPM): eighth notes are 4 Hz, the extractor's rate cap, so it thins them. Used for the frozen
 *     "routing off is bit-identical" hashes, which were recorded from the code as it was BEFORE routing existed.
 *   - `SONG_100` (100 BPM): bass every 1.2 s, eighths every 0.3 s (3.3 Hz, under the cap). Used to check the routing.
 *
 * The rig covers every routing outcome: two strips (bass), a fast small accent light (high), a slow LIFX lamp on a lamp
 * post (mid), a slow LIFX lamp on a sconce (auto 'high' demoted to mid), and a plug and a cloud bulb that never pulse.
 */
import { planShowDetailed } from '../src/services/planShow'
import { DEFAULT_PULSE_LOCK_SETTINGS, type PulseLockSettings } from '../src/services/pulseLock'
import type { PulseOnset } from '../src/services/pulseExtractor'
import { deriveSections, labelSections, splitSectionsByPhrase } from '../src/services/songStructure'
import { COLOR_THEMES, LightType, type Effect, type Light, type TimelinePoint } from '../src/types/models'

export const DURATION = 64
const STEP = 0.05
const OFFSET = 0.31

const round3 = (v: number) => Math.round(v * 1000) / 1000
export const mulberry32 = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const levelAt = (time: number) => (time < 16 ? 35 : time < 40 ? 85 : time < 56 ? 95 : 40)

export interface SongTruth {
  onsets: PulseOnset[]
  /** Exact (un-jittered) times of the bass onsets: beats 1 and 3. */
  bass: number[]
  /** Exact times of every eighth note (the high onsets). */
  eighths: number[]
}

export interface BuildSongOptions {
  /** `false` drops the band fields (an analysis from before the backend sent them). */
  withBands?: boolean
  /** `false` removes the pure high onsets (only the bass onsets remain, and the mid band never had any). */
  withHigh?: boolean
}

export const makeSong = (bpm: number) => {
  const beat = 60 / bpm
  const bar = 4 * beat
  const eighth = beat / 2

  const timeline: TimelinePoint[] = (() => {
    const points: TimelinePoint[] = []
    for (let i = 0; i * STEP <= DURATION; i++) {
      const time = round3(i * STEP)
      const sinceBeat = time % beat
      const level = levelAt(time)
      points.push({
        time, beat: sinceBeat < STEP,
        bass: Math.min(100, level * 0.5), mid: Math.min(100, level * 0.8), high: Math.min(100, level * 0.4), volume: level,
      })
    }
    return points
  })()

  const sections = labelSections(timeline, splitSectionsByPhrase(deriveSections(timeline, DURATION), timeline, bpm, DURATION))

  const buildSong = (options: BuildSongOptions = {}): SongTruth => {
    const withBands = options.withBands !== false
    const withHigh = options.withHigh !== false
    const rand = mulberry32(4242)
    const onsets: PulseOnset[] = []
    const bass: number[] = []
    const eighths: number[] = []
    const jitter = () => (rand() * 2 - 1) * 0.006
    const bars = Math.floor((DURATION - OFFSET) / bar)
    for (let b = 0; b < bars; b++) {
      for (let slot = 0; slot < 8; slot++) {
        const t = OFFSET + b * bar + slot * eighth
        if (t >= DURATION - 0.5) continue
        const isBass = slot === 0 || slot === 4
        eighths.push(t)
        if (isBass) bass.push(t)
        if (!withHigh && !isBass) continue
        const time = round3(t + jitter())
        if (!withBands) {
          onsets.push({ time, strength: isBass ? 85 : 60, pitchHz: 0 })
        } else if (isBass) {
          onsets.push({ time, strength: 85, pitchHz: 0, bassStrength: 90, midStrength: 6, highStrength: withHigh ? 90 : 4 })
        } else {
          onsets.push({ time, strength: 60, pitchHz: 0, bassStrength: 4, midStrength: 6, highStrength: 90 })
        }
      }
    }
    onsets.sort((a, b) => a.time - b.time)
    return { onsets, bass, eighths }
  }

  const plan = (settings: PulseLockSettings | undefined, options: PlanOptions = {}) => {
    let id = 0
    return planShowDetailed({
      lights: options.lights ?? buildRig(), timeline, sections, bpm, duration: options.duration ?? DURATION, theme: advent,
      density: options.density ?? 'sparse', premade: true, variation: options.variation ?? 1, allowDeviceEffects: false,
      pulseLock: settings, onsets: options.onsets ?? buildSong().onsets, pulseLockBase: true, newId: () => `plan_${++id}`,
    })
  }

  return { bpm, beat, bar, eighth, timeline, sections, buildSong, plan }
}

export const STRIP_LONG = 'strip-long'
export const STRIP_B = 'strip-b'
export const SCONCE_FAST = 'sconce-fast'
export const LAMP_SLOW = 'lamp-slow'
export const LIFX_SCONCE = 'lifx-sconce'
export const PLUG = 'plug'
export const CLOUD = 'cloud'

/** Build a fresh rig (callers may mutate their copy). */
export const buildRig = (): Light[] => [
  {
    id: STRIP_LONG, name: 'Roof strip', type: LightType.GoveeStrip, entityId: 'light.h6176_roof', position: { x: 40, y: 80 },
    position3d: { x: 3, y: 4, z: 0 }, fixtureMeshType: 'strip',
    stripPoints3d: [{ x: 0, y: 4, z: 0 }, { x: 6, y: 4, z: 0 }],
  },
  { id: STRIP_B, name: 'Strip B', type: LightType.GoveeStrip, entityId: 'light.h6175_b', position: { x: 70, y: 80 }, position3d: { x: 9, y: 4, z: 0 }, fixtureMeshType: 'strip' },
  {
    id: SCONCE_FAST, name: 'Accent sconce', type: LightType.GoveeBulb, transportType: 'local_lan', entityId: 'light.h6008_sconce',
    position: { x: 100, y: 80 }, position3d: { x: 1, y: 2, z: 0.4 }, fixtureMeshType: 'sconce',
  },
  {
    id: LAMP_SLOW, name: 'Lamp post', type: LightType.LifxBulb, entityId: 'light.lifx_lamp', position: { x: 130, y: 80 },
    position3d: { x: 5, y: 1, z: 3 }, fixtureMeshType: 'lamp_post', supportedEffects: ['pulse', 'colorloop'],
  },
  {
    id: LIFX_SCONCE, name: 'LIFX sconce', type: LightType.LifxBulb, entityId: 'light.lifx_sconce', position: { x: 160, y: 80 },
    position3d: { x: 7, y: 2, z: 0.4 }, fixtureMeshType: 'sconce', supportedEffects: ['pulse', 'colorloop'],
  },
  { id: PLUG, name: 'Tree plug', type: LightType.GeenioSocket, entityId: 'switch.tree_plug', position: { x: 190, y: 80 } },
  { id: CLOUD, name: 'Cloud bulb', type: LightType.GoveeBulb, entityId: 'light.h6008_cloud', position: { x: 220, y: 80 } },
]

const advent = COLOR_THEMES.find(t => t.name === 'Advent')!

export const pulseSettings = (extra: Partial<PulseLockSettings> & Record<string, unknown> = {}): PulseLockSettings =>
  ({ ...DEFAULT_PULSE_LOCK_SETTINGS, enabled: true, scope: 'all', ...extra }) as PulseLockSettings

export interface PlanOptions {
  lights?: Light[]
  onsets?: PulseOnset[]
  variation?: number
  density?: 'sparse' | 'normal' | 'dense'
  duration?: number
}

export const SONG_120 = makeSong(120)
export const SONG_100 = makeSong(100)

/** FNV-1a over a string, as 8 hex digits. */
export const fnv = (text: string): string => {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

export const hashPlan = (result: { effects: Effect[]; pulse: unknown }): string => fnv(JSON.stringify({ effects: result.effects, pulse: result.pulse }))

/** The old-behaviour matrix whose hashes are frozen in `bandrouting.checks.ts`: global band x variation x scope (+ beat-grid). */
export const LEGACY_MATRIX: Array<{ key: string; band: 'all' | 'bass' | 'mid' | 'high'; variation: number; scope: 'all' | 'peaks'; allowBeatGrid: boolean }> = []
for (const band of ['all', 'bass', 'mid', 'high'] as const) {
  for (const variation of [1, 2, 3]) {
    for (const scope of ['all', 'peaks'] as const) {
      LEGACY_MATRIX.push({ key: `${band}/v${variation}/${scope}`, band, variation, scope, allowBeatGrid: false })
    }
  }
}
LEGACY_MATRIX.push({ key: 'all/v1/all/beatgrid', band: 'all', variation: 1, scope: 'all', allowBeatGrid: true })
LEGACY_MATRIX.push({ key: 'bass/v2/all/beatgrid', band: 'bass', variation: 2, scope: 'all', allowBeatGrid: true })
