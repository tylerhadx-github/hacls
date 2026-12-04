/**
 * Fixture shared by `scenepulse.checks.ts` (and nothing else): a Carol-like song (133 s, 152 BPM, 3/4 four-note ostinato,
 * three energy plateaus, one noise section) and the 10-light house rig of the live Carol walkthrough (the H6176 strip out
 * of the show, three strips with a Govee cloud scene entity, a LIFX lamp, three cloud-only Govee lamps, two switches).
 * Pure data and builders: no checks, no output.
 */
import type { PulseOnset } from '../src/services/pulseExtractor'
import { deriveSections, labelSections, splitSectionsByPhrase } from '../src/services/songStructure'
import { LightType, type Light, type TimelinePoint } from '../src/types/models'

export const DURATION = 133
export const BPM = 152
export const BEAT = 60 / BPM
const STEP = 0.05
const round3 = (v: number) => Math.round(v * 1000) / 1000

const mulberry32 = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

export const timeline: TimelinePoint[] = (() => {
  const points: TimelinePoint[] = []
  for (let i = 0; i * STEP <= DURATION; i++) {
    const time = round3(i * STEP)
    const sinceBeat = time % BEAT
    const envelope = Math.exp(-sinceBeat / (BEAT * 0.35))
    const level = time < 30 ? 15 + (time / 30) * 55 : time < 70 ? 70 : time < 100 ? 95 : time < 115 ? 60 : 35
    points.push({
      time, beat: sinceBeat < STEP,
      bass: Math.min(100, level * 0.5 + 20 * envelope), mid: Math.min(100, level * 0.8 + 8 * envelope),
      high: Math.min(100, level * 0.4 + 5 * envelope), volume: Math.min(100, level + 4 * envelope),
    })
  }
  return points
})()

export const sections = labelSections(timeline, splitSectionsByPhrase(deriveSections(timeline, DURATION), timeline, BPM, DURATION))

/** Onsets of a four-note 3/4 ostinato (jitter 10 ms, 10% missing, 10% stray) with per-band strengths; noise in section 0. */
export const onsets: PulseOnset[] = (() => {
  const out: PulseOnset[] = []
  const rand = mulberry32(2026)
  const bar = 3 * BEAT
  sections.forEach((section, index) => {
    const loudness = section.endTime <= 30 ? 45 : section.startTime >= 100 ? 40 : 95
    if (index === 0) {
      for (let t = section.startTime + rand() * 0.9; t < section.endTime; t += 0.12 + rand() * 1.4) {
        out.push({ time: round3(t), strength: Math.round(20 + rand() * 60), pitchHz: 0, bassStrength: 30, midStrength: 30, highStrength: 30 })
      }
      return
    }
    const truth: number[] = []
    for (let b = 0; b * bar + 0.37 < section.endTime; b++) {
      for (const beat of [0, 1, 1.5, 2]) {
        const t = 0.37 + b * bar + beat * BEAT
        if (t < section.startTime || t >= section.endTime) continue
        truth.push(t)
        if (rand() < 0.1) continue
        const strength = Math.round(loudness * (0.9 + 0.2 * rand()))
        out.push({ time: round3(t + (rand() * 2 - 1) * 0.01), strength, pitchHz: 0, bassStrength: strength, midStrength: strength, highStrength: Math.round(strength * 0.6) })
      }
    }
    const strays = Math.round((0.1 * out.length) / Math.max(1, index + 1))
    for (let k = 0; k < strays; k++) {
      const t = round3(section.startTime + rand() * (section.endTime - section.startTime))
      if (truth.some(x => Math.abs(x - t) < 0.06)) continue
      const strength = Math.round(loudness * (0.3 + 0.5 * rand()))
      out.push({ time: t, strength, pitchHz: 0, bassStrength: strength, midStrength: strength, highStrength: strength })
    }
  })
  return out.sort((a, b) => a.time - b.time)
})()

const goveeScenes = ['Twinkle', 'Candlelight', 'Snowflake', 'Energetic', 'Breathe', 'Crossing', 'Christmas']

/** The ids of the strips that run scenes through a cloud scene entity (`light.strip_scene_N`). */
export const SCENE_STRIP_IDS = ['h6176-2', 'h6176-3', 'h6175'] as const

/**
 * The live house rig. `music` gives the strips a music-mode select (peak sections then run a music mode, which this
 * feature never drops); `cloudScenes` gives each strip a scene entity (else its scenes go to its local entity).
 */
export const buildRig = (opts: { music?: boolean; cloudScenes?: boolean; whiteStrip?: boolean } = {}): Light[] => {
  const { music = false, cloudScenes = true, whiteStrip = false } = opts
  const extra = (n: number): Partial<Light> => ({
    ...(cloudScenes ? { sceneEntityId: `light.strip_scene_${n}`, sceneEffects: goveeScenes } : {}),
    ...(music ? { musicModeEntityId: `select.strip_music_${n}`, supportedMusicModes: ['Energic', 'Rhythm'] } : {}),
  })
  return [
    { id: 'h6176', name: 'H6176', entityId: 'light.h6176', type: LightType.GoveeStrip, position: { x: 40, y: 60 }, hasSegments: true, segmentCount: 10, supportedEffects: goveeScenes, inShow: false },
    { id: 'h6176-2', name: 'H6176 2', entityId: 'light.h6176_2', type: LightType.GoveeStrip, position: { x: 100, y: 60 }, hasSegments: true, segmentCount: 10, supportedEffects: goveeScenes, ...extra(2) },
    { id: 'h6176-3', name: 'H6176 3', entityId: 'light.h6176_3', type: LightType.GoveeStrip, position: { x: 160, y: 60 }, hasSegments: true, segmentCount: 10, supportedEffects: goveeScenes, ...extra(3) },
    { id: 'h6175', name: 'H6175', entityId: 'light.h6175', type: LightType.GoveeStrip, position: { x: 220, y: 60 }, hasSegments: true, segmentCount: 10, supportedEffects: goveeScenes, ...extra(4) },
    { id: 'green-lamp', name: 'Green Lamp', entityId: 'light.green_lamp', type: LightType.LifxBulb, position: { x: 280, y: 80 }, supportedEffects: ['colorloop', 'pulse', 'morph', 'flame'] },
    { id: 'downstairs', name: 'Downstairs Light', entityId: 'light.downstairs_light', type: LightType.GoveeBulb, position: { x: 340, y: 80 }, supportedEffects: goveeScenes },
    { id: 'deer-lamp', name: 'Deer Lamp Light', entityId: 'light.deer_lamp_light', type: LightType.GoveeBulb, position: { x: 400, y: 80 }, supportedEffects: goveeScenes },
    { id: 'cougar-lamp', name: 'Cougar Lamp Light', entityId: 'light.cougar_lamp_light', type: LightType.GoveeBulb, position: { x: 460, y: 80 }, supportedEffects: goveeScenes },
    { id: 'switch-1', name: 'Switch 1', entityId: 'switch.switch_1', type: LightType.GeenioSocket, position: { x: 520, y: 120 } },
    { id: 'switch-2', name: 'Switch 2', entityId: 'switch.switch_2', type: LightType.GeenioSocket, position: { x: 580, y: 120 } },
    // a local white strip always has a plain colour cue: with it every section already has a pulse lane (nothing is "skipped only because of scenes")
    ...(whiteStrip ? [{ id: 'white-strip', name: 'White Strip', entityId: 'light.white_strip', type: LightType.GoveeStripWhite, position: { x: 640, y: 120 } } as Light] : []),
  ]
}
