/**
 * Headless checks for the `piano_keys` visual concept core (ADR-010 Slice 1a): `src/services/visualConceptPianoKeys.ts` and
 * `src/services/visualConceptMetrics.ts`. Run with `yarn check:concepts`. No audio, no network, no Home Assistant, no
 * hardware: every song is synthetic and in memory. `Math.random` throws, and every input is deep-frozen (a mutation of an
 * input would throw), so the checks also prove the planner is deterministic and does not touch its input.
 *
 * What it proves, on synthetic songs:
 *  - an ascending scale over 3 strips fires the strips in placement order (not id order, not list order), reversed for `rtl`;
 *  - a repeating 4-note ostinato (Bb4 A4 Bb4 G4, with pitch jitter) maps to the same lights in every bar, with 3 and with 4 strips;
 *  - a section with fewer than 60 % confident onsets falls back to the band tilt (exactly 60 % does not); notes under
 *    confidence 0.35 get no cue; an unknown confidence counts as 0.5; a section with no pitch and no band data is skipped;
 *  - fewer than 2 fast lights gives no effects and a reason; cloud lamps, cloud strips, per-segment entities, plugs, relays,
 *    white strips, slow lights and lights not in the show are never driven (slow lights only get a steady colour when asked);
 *  - a dense onset stream respects the per-light minimum gap, the per-light and whole-stage notes per second, and the call
 *    ceiling (weakest notes dropped first, counted); calm sections run at half rate; peak sections take 6 notes per second;
 *  - the output is byte-identical across runs and for any onset order; cues carry the concept tags, never overlap, tile the
 *    claimed span, stay in the palette and inside the 35 to 100 % brightness range, stop before a pre-peak build-up ramp;
 *  - the metrics: Spearman rho (a known value), key coverage and cued share, and they reject corrupted shows.
 * The acceptance predicates are re-implemented here from the effects alone and are themselves run on corrupted shows that must
 * be rejected. Real source mutations of every rule are run by `node scripts/concepts.mutate.mjs`.
 */
import {
  DEFAULT_PIANO_KEYS_LIMITS, PIANO_KEYS_BRIGHTNESS_MAX, PIANO_KEYS_BRIGHTNESS_MIN, PIANO_KEYS_MIN_CONFIDENCE, PIANO_KEYS_PEAK_RATE,
  PIANO_KEYS_SUSTAIN_SEC, binByQuantile, bandTilt, isConfidentPitch, pianoKeysCallBudget, pianoKeysRoles, planPianoKeys,
  type PianoKeysInput, type PianoKeysOnset, type PianoKeysResult, type PianoKeysRgb, type PianoKeysSection,
} from '../src/services/visualConceptPianoKeys'
import { averageRanks, scorePianoKeys, spearman, PIANO_KEYS_RHO_TARGET } from '../src/services/visualConceptMetrics'
import { PULSE_REST_BRIGHTNESS, SLOW_LIGHT_MIN_PULSE_SPACING, applyPulseLock, pulseCallCeiling, pulseSectionTiers } from '../src/services/pulseLock'
import { SECTION_EDGE_SLACK } from '../src/services/pulseSceneSections'
import { PULSE_DEFAULTS } from '../src/services/pulseExtractor'
import { TRANSPORT_CALL_CEILING } from '../src/services/showSyncScore'
import { YamlGenerator } from '../src/services/yamlGenerator'
import { countServiceCalls, estimateServiceCalls } from '../src/services/showCallEstimate'
import fs from 'node:fs'
import path from 'node:path'
import { arePlanSettingsEqual, computeTimelineHash, diffPlanSettings, formatGeneratedShowSummary, normalizePlanSettings, planSettingsFor, planShowDetailed, shouldGroupCalls, type PlanShowInput } from '../src/services/planShow'
import { normalizeShow } from '../src/services/showNormalize'
import { searchCueBudget, VISUAL_CONCEPT_PULSE_RESERVE, VISUAL_CONCEPT_REANALYSE_WARNING, visualConceptForNewSong, applyVisualConcepts, conceptReservedWindows, isOpeningWhiteAccent, pianoKeysRigStatus, sanitizeVisualConcept, sectionColours, spliceVisualConcept, summarizeVisualConcept } from '../src/services/visualConceptPass'
import { buildSyncPanel, syncPanelKey } from '../src/services/showSyncPanel'
import { deriveSections, labelSections, splitSectionsByPhrase } from '../src/services/songStructure'
import { DEFAULT_PULSE_LOCK_SETTINGS } from '../src/services/pulseLock'
import { COLOR_THEMES, EffectType, LightType, type Effect, type ExportConfig, type Light, type TimelinePoint } from '../src/types/models'

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) passed++
  else {
    failed++
    console.error(`FAIL ${name}${detail ? `: ${detail}` : ''}`)
  }
}
const near = (a: number, b: number, tol = 1e-6) => Math.abs(a - b) <= tol
Math.random = () => { throw new Error('Math.random must not be used') }

const mulberry32 = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v)
  }
  return value
}

// ---------- fixtures ----------
const RED: PianoKeysRgb = { r: 255, g: 40, b: 40 }
const GREEN: PianoKeysRgb = { r: 40, g: 200, b: 60 }
const FALLBACK: PianoKeysRgb = { r: 200, g: 200, b: 0 }
const PALETTE = [RED, GREEN]
const COLORS = new Map<number, PianoKeysRgb>([[0, RED], [1, GREEN]])
const BPM = 152

const light = (id: string, extra: Partial<Light> & { x?: number } = {}): Light => {
  const { x = 0, ...rest } = extra
  return { id, name: id.toUpperCase(), type: LightType.GoveeStrip, entityId: `light.h6176_${id}`, position: { x: 0, y: 0 }, position3d: { x, y: 1, z: 0 }, ...rest }
}
/** Three strips whose left-to-right placement is NOT their id order and NOT their list order: zulu(1) mike(2) alpha(3). */
const STRIPS = [light('alpha', { x: 3 }), light('zulu', { x: 1 }), light('mike', { x: 2 })]
const STAGE_IDS = ['zulu', 'mike', 'alpha']
const LIFX = light('lifx', { type: LightType.LifxBulb, entityId: 'light.lifx_lamp', x: 9 })
const CLOUD_BULB = light('cloudbulb', { type: LightType.GoveeBulb, entityId: 'light.h6001_bulb', x: 8 })
const PLUG = light('plug', { type: LightType.GeenioSocket, entityId: 'switch.tree', x: 7 })

const section = (startTime: number, endTime: number, tier: PianoKeysSection['tier'], groupId = 0, label = 'Section'): PianoKeysSection =>
  ({ startTime, endTime, tier, groupId, label })
const note = (time: number, hz: number, pitchConfidence: number | undefined = 0.8, strength = 70, extra: Partial<PianoKeysOnset> = {}): PianoKeysOnset =>
  ({ time, strength, pitchHz: hz, ...(pitchConfidence === undefined ? {} : { pitchConfidence }), ...extra })

let idCounter = 0
const plan = (over: Partial<PianoKeysInput>): PianoKeysResult => {
  idCounter = 0
  const { newId, sectionColors, ...data } = {
    sections: [section(0, 30, 'groove')],
    onsets: [] as PianoKeysOnset[],
    lights: STRIPS,
    sectionColors: COLORS,
    fallbackColor: FALLBACK,
    duration: 60,
    bpm: BPM,
    callCeiling: 100000,
    newId: () => `pk_${++idCounter}`,
    ...over,
  }
  // a frozen deep copy of the data: a write to the input would throw (modules are strict)
  const input: PianoKeysInput = { ...deepFreeze(structuredClone(data)), sectionColors: new Map(sectionColors), newId }
  return planPianoKeys(input)
}
const flashesOf = (r: PianoKeysResult): Effect[] => r.effects.filter(e => e.parameters.pulseFlash)
const tagged = (e: Effect) => (e.parameters as { visualConcept?: boolean }).visualConcept === true
const ids = (r: PianoKeysResult): string => r.effects.map(e => e.id).join(',')

// ---------- independent acceptance predicates (from the effects alone) ----------
const EPS = 1e-6
const timesBy = (effects: readonly Effect[], pick: (e: Effect) => boolean) => {
  const map = new Map<string, number[]>()
  for (const e of effects.filter(pick)) map.set(e.lightId, [...(map.get(e.lightId) ?? []), e.startTime])
  for (const list of map.values()) list.sort((a, b) => a - b)
  return map
}
/** The most entries in any half-open 1 s window. */
const maxInWindow = (times: readonly number[]) => {
  const t = [...times].sort((a, b) => a - b)
  let most = 0
  for (let i = 0; i < t.length; i++) most = Math.max(most, t.filter(x => x >= t[i] - EPS && x < t[i] + 1 - EPS).length)
  return most
}
const predicates = {
  onlyLights: (effects: readonly Effect[], allowed: ReadonlySet<string>) => effects.every(e => allowed.has(e.lightId)),
  minGap: (effects: readonly Effect[], gap: number) =>
    [...timesBy(effects, e => !!e.parameters.pulseFlash).values()].every(list => list.every((t, i) => i === 0 || t - list[i - 1] >= gap - EPS)),
  perLightRate: (effects: readonly Effect[], cap: number) => [...timesBy(effects, e => !!e.parameters.pulseFlash).values()].every(list => maxInWindow(list) <= cap),
  totalRate: (effects: readonly Effect[], cap: number) => maxInWindow([...timesBy(effects, e => !!e.parameters.pulseFlash).values()].flat()) <= cap,
  underCeiling: (effects: readonly Effect[], ceiling: number) => effects.length <= ceiling,
  noOverlap: (effects: readonly Effect[]) => {
    for (const lightId of new Set(effects.map(e => e.lightId))) {
      const mine = effects.filter(e => e.lightId === lightId).sort((a, b) => a.startTime - b.startTime)
      if (mine.some((e, i) => e.endTime <= e.startTime + EPS || (i > 0 && mine[i - 1].endTime > e.startTime + EPS))) return false
    }
    return true
  },
  callsPerLightPerSec: (effects: readonly Effect[]) => Math.max(0, ...[...timesBy(effects, () => true).values()].map(maxInWindow)),
}

// =========================================================================================================
// 1. ascending scale across 3 strips fires the strips in order
// =========================================================================================================
const scale = Array.from({ length: 12 }, (_, i) => note(1 + 0.4 * i, 261.63 * 2 ** (i / 12)))
const scaleRun = plan({ onsets: scale })
check('scale: status ok with no reason', scaleRun.ok && scaleRun.status === 'ok' && scaleRun.reason === '')
check('scale: the stage is in placement order, not id order or list order', scaleRun.stage.map(s => s.lightId).join() === STAGE_IDS.join(), scaleRun.stage.map(s => s.lightId).join())
check('scale: registers are 0,1,2 for zulu, mike, alpha', scaleRun.stage.every((s, i) => s.register === i && s.order === i + 1))
const scaleSeq = flashesOf(scaleRun).map(e => STAGE_IDS.indexOf(e.lightId))
check('scale: 12 notes fire strips 0,0,0,0,1,1,1,1,2,2,2,2 (low to high, left to right)', scaleSeq.join() === '0,0,0,0,1,1,1,1,2,2,2,2', scaleSeq.join())
check('scale: each flash is at its note time', flashesOf(scaleRun).every((e, i) => near(e.startTime, scale[i].time, 1e-3)))
check('scale: report says pitch mode, no fallback, 3 of 3 registers, nothing dropped', (() => {
  const s = scaleRun.report.sections[0]
  return s.status === 'played' && s.mode === 'pitch' && !s.fallback && s.registers === 3 && s.registersUsed === 3 && s.dropped === 0 && s.confidentShare === 1 && s.qualifying === 12 && s.kept === 12
})())
check('scale: totals match the effects (calls = cues, kept = flashes)', scaleRun.report.totals.calls === scaleRun.effects.length && scaleRun.report.totals.kept === flashesOf(scaleRun).length && scaleRun.notes.length === 12)
const scaleRtl = plan({ onsets: scale, direction: 'rtl' })
check('scale rtl: the lowest register is the right-most strip and the scale fires alpha, mike, zulu', flashesOf(scaleRtl).map(e => e.lightId).filter((id, i) => i % 4 === 0).join() === 'alpha,mike,zulu' && scaleRtl.stage[0].lightId === 'alpha')
check('scale: with 2 strips the same scale splits 6 and 6', (() => {
  const r = plan({ onsets: scale, lights: STRIPS.slice(0, 2) })
  const seq = flashesOf(r).map(e => r.stage.findIndex(s => s.lightId === e.lightId))
  return seq.join() === '0,0,0,0,0,0,1,1,1,1,1,1'
})())
{
  // one pitch shared by notes in different order of arrival is the same register (binning is by value, not arrival)
  const bins = binByQuantile([5, 1, 3, 2, 6, 4], 3, 0.5)
  check('binByQuantile: six distinct values into 3 bins, aligned with the input order', bins.join() === '2,0,1,0,2,1', bins.join())
  check('binByQuantile: values closer than the cluster gap share a bin', (() => {
    const b = binByQuantile([1, 1.1, 1.2, 1.3, 5, 9], 3, 0.5)
    return b[0] === b[1] && b[1] === b[2] && b[2] === b[3]
  })())
  check('binByQuantile: fewer clusters than bins cuts the biggest cluster by rank so every bin is used', (() => {
    const b = binByQuantile([1, 1.1, 1.2, 1.3, 5, 9], 4, 0.5)
    return new Set(b).size === 4 && b[0] <= b[1] && b[1] <= b[2] && b[2] <= b[3] && b[3] < b[4] && b[4] < b[5] && b[0] === 0 && b[5] === 3 && b[4] === 2 && b[3] === 1
  })(), binByQuantile([1, 1.1, 1.2, 1.3, 5, 9], 4, 0.5).join())
  check('binByQuantile: identical values are never cut (a strip stays dark rather than splitting one pitch)', (() => {
    const b = binByQuantile([7, 7, 7, 7, 7, 9], 3, 0.5)
    return new Set(b.slice(0, 5)).size === 1 && b[5] > b[0]
  })())
  check('binByQuantile: the cut is by rank, never between equal values', (() => {
    const b = binByQuantile([1, 1, 1, 1, 1.2, 1.2, 1.2, 1.2], 2, 0.5)
    return b.join() === '0,0,0,0,1,1,1,1'
  })())
  check('binByQuantile: empty input and one bin are safe', binByQuantile([], 3, 0.5).length === 0 && binByQuantile([1, 2, 3], 1, 0.5).join() === '0,0,0')
}

// =========================================================================================================
// 2. repeated 4-note ostinato maps to the same lights each bar
// =========================================================================================================
const rnd = mulberry32(11)
const OSTINATO_PITCHES = [466.16, 440.0, 466.16, 392.0] // Bb4 A4 Bb4 G4
const BARS = 16
const ostinato: PianoKeysOnset[] = []
for (let bar = 0; bar < BARS; bar++) {
  OSTINATO_PITCHES.forEach((hz, k) => ostinato.push(note(1 + bar * 1.6 + k * 0.4, hz + (rnd() * 6 - 3), 0.6 + rnd() * 0.3, 55 + Math.round(rnd() * 30))))
}
const lightPerNote = (r: PianoKeysResult, count: number) => {
  const fl = flashesOf(r)
  return Array.from({ length: count }, (_, i) => r.stage.findIndex(s => s.lightId === fl[i]?.lightId))
}
for (const strips of [3, 4] as const) {
  const rig = [...STRIPS, light('yankee', { x: 4 })].slice(0, strips)
  const r = plan({ onsets: ostinato, lights: rig, sections: [section(0, 40, 'groove')] })
  const lanes = lightPerNote(r, BARS * 4)
  check(`ostinato (${strips} strips): every note got a flash`, flashesOf(r).length === BARS * 4, String(flashesOf(r).length))
  const perClass = [0, 1, 2, 3].map(k => new Set(lanes.filter((_, i) => i % 4 === k)))
  if (strips === 3) {
    check(`ostinato (3 strips, 3 note clusters): each of the 4 positions in the bar uses exactly one light in all ${BARS} bars`, perClass.every(s => s.size === 1), perClass.map(s => [...s].join('/')).join(' | '))
    check('ostinato (3 strips): Bb4 at positions 0 and 2 share one light', [...perClass[0]][0] === [...perClass[2]][0])
    const g = [...perClass[3]][0], a = [...perClass[1]][0], bb = [...perClass[0]][0]
    check('ostinato (3 strips): G4 < A4 < Bb4 in register, so lower notes sit left of higher notes', g < a && a < bb, `${g} ${a} ${bb}`)
  } else {
    // 4 strips, 3 pitches: the biggest cluster (Bb4, twice a bar) is cut by rank so no strip stays dark; G4 and A4 keep one strip each
    check('ostinato (4 strips, 3 note clusters): all 4 strips play (key coverage 4 of 4)', r.report.sections[0].registersUsed === 4, String(r.report.sections[0].registersUsed))
    check('ostinato (4 strips): G4 and A4 each sit on exactly one strip, G4 left of A4', perClass[3].size === 1 && perClass[1].size === 1 && [...perClass[3]][0] < [...perClass[1]][0])
    const bbStrips = new Set([...perClass[0], ...perClass[2]])
    check('ostinato (4 strips): the cut Bb4 cluster takes the two right-most strips, both above A4', bbStrips.size === 2 && [...bbStrips].every(s => s > [...perClass[1]][0]) && [...bbStrips].sort().join() === '2,3', [...bbStrips].join('/'))
  }
  const m = scorePianoKeys({ onsets: ostinato, effects: r.effects, stageLightIds: r.stage.map(s => s.lightId) })
  check(`ostinato (${strips} strips): rho >= ${PIANO_KEYS_RHO_TARGET} and every strip-register used is consistent`, m.rho !== null && m.rho >= PIANO_KEYS_RHO_TARGET, String(m.rho))
}
check('ostinato with 3 strips: G4, A4, Bb4 are the three registers (key coverage 3 of 3)', (() => {
  const r = plan({ onsets: ostinato, sections: [section(0, 40, 'groove')] })
  return r.report.sections[0].registersUsed === 3
})())

// =========================================================================================================
// 3. confidence gating and the spectral-tilt fallback
// =========================================================================================================
check('isConfidentPitch: 0.35 counts, 0.34 does not, unknown counts as 0.5, no pitch never counts', isConfidentPitch({ pitchHz: 440, pitchConfidence: PIANO_KEYS_MIN_CONFIDENCE }) && !isConfidentPitch({ pitchHz: 440, pitchConfidence: 0.34 }) && isConfidentPitch({ pitchHz: 440 }) && !isConfidentPitch({ pitchHz: 0, pitchConfidence: 0.9 }) && !isConfidentPitch({ pitchHz: Number.NaN }))
check('bandTilt: bass-heavy is low, high-heavy is high, all zero is the middle, missing band data is undefined', bandTilt({ bassStrength: 90, midStrength: 5, highStrength: 5 })! < 0.3 && bandTilt({ bassStrength: 5, midStrength: 5, highStrength: 90 })! > 1.7 && bandTilt({ bassStrength: 0, midStrength: 0, highStrength: 0 }) === 1 && bandTilt({ midStrength: 5 }) === undefined)

const BANDS = [
  { bassStrength: 80, midStrength: 15, highStrength: 5 },
  { bassStrength: 10, midStrength: 70, highStrength: 20 },
  { bassStrength: 5, midStrength: 15, highStrength: 80 },
]
// section A (0-20): 24 notes, 25 % confident, pitch runs the wrong way on purpose; section B (20-40): confident pitch, no band data
const lowConf: PianoKeysOnset[] = Array.from({ length: 24 }, (_, k) => note(1 + 0.5 * k, 900 - 20 * k, k < 6 ? 0.9 : 0.2, 70, BANDS[k % 3]))
const confidentB: PianoKeysOnset[] = Array.from({ length: 24 }, (_, k) => note(21 + 0.5 * k, [392, 440, 466.16][k % 3]))
const twoSections = [section(0, 20, 'groove', 0, 'A'), section(20, 40, 'groove', 1, 'B')]
const fb = plan({ onsets: [...lowConf, ...confidentB], sections: twoSections })
{
  const [a, b] = fb.report.sections
  check('fallback: the 25 % confident section A uses the band tilt (fallback true, low_confidence)', a.fallback && a.mode === 'tilt' && a.fallbackReason === 'low_confidence' && near(a.confidentShare, 0.25, 1e-9), JSON.stringify(a))
  check('fallback: the confident section B stays on pitch (fallback false)', !b.fallback && b.mode === 'pitch' && b.fallbackReason === '' && b.confidentShare === 1, JSON.stringify(b))
  const aFlashes = flashesOf(fb).filter(e => e.startTime < 20)
  const aLanes = aFlashes.map(e => STAGE_IDS.indexOf(e.lightId))
  const expected = Array.from({ length: 24 }, (_, k) => k % 3)
  check('fallback: section A notes follow the band tilt (bass note low strip, mid note middle, high note high), not the reversed pitch', aLanes.join() === expected.join(), aLanes.join())
  check('fallback: a warning names the section and the share', fb.report.warnings.some(w => /25% of onsets/.test(w)) && fb.report.totals.fallbackSections === 1, fb.report.warnings.join(' | '))
  check('fallback: low-confidence notes DO get cues in tilt mode (all 24 played)', aFlashes.length === 24 && a.qualifying === 24)
}
{
  // exactly 60 % confident stays on pitch, 56 % falls back (25 onsets each, band data present in both)
  const mk = (confidentCount: number) => Array.from({ length: 25 }, (_, k) => note(1 + 0.5 * k, [392, 440, 466.16, 523.25, 349.23][k % 5], k < confidentCount ? 0.8 : 0.2, 70, BANDS[k % 3]))
  const at60 = plan({ onsets: mk(15) }).report.sections[0]
  const at56 = plan({ onsets: mk(14) }).report.sections[0]
  check('fallback boundary: 15 of 25 (exactly 60 %) confident stays on pitch', at60.mode === 'pitch' && !at60.fallback && at60.confidentShare === 0.6, JSON.stringify(at60))
  check('fallback boundary: 14 of 25 (56 %) falls back to the tilt', at56.mode === 'tilt' && at56.fallback, JSON.stringify(at56))
}
{
  // 70 % confident (pitch mode): the 30 % under 0.35 get NO cue, the confident ones do
  const mix = Array.from({ length: 30 }, (_, k) => note(1 + 0.5 * k, [392, 440, 466.16][k % 3], k % 10 < 7 ? 0.8 : 0.2))
  const r = plan({ onsets: mix })
  const flashTimes = flashesOf(r).map(e => e.startTime)
  const confidentTimes = mix.filter(o => (o.pitchConfidence ?? 0) >= 0.35).map(o => o.time)
  const lowTimes = mix.filter(o => (o.pitchConfidence ?? 0) < 0.35).map(o => o.time)
  check('confidence gate: pitch mode with 21 confident notes of 30 flashes exactly the confident notes', r.report.sections[0].mode === 'pitch' && flashTimes.length === 21 && confidentTimes.every(t => flashTimes.some(f => near(f, t, 1e-3))), `${flashTimes.length}`)
  check('confidence gate: notes under confidence 0.35 get no flash', lowTimes.every(t => !flashTimes.some(f => Math.abs(f - t) < 0.2)), lowTimes.join())
  check('confidence gate: the report counts 21 qualifying of 30 onsets (share 0.7)', r.report.sections[0].qualifying === 21 && r.report.sections[0].onsets === 30 && r.report.sections[0].confidentShare === 0.7)
}
{
  const legacy = Array.from({ length: 24 }, (_, k) => note(1 + 0.5 * k, [392, 440, 466.16][k % 3], undefined))
  const r = plan({ onsets: legacy })
  check('legacy analysis: no pitchConfidence counts as 0.5, so pitch mode and all 24 notes play', r.report.sections[0].mode === 'pitch' && flashesOf(r).length === 24 && r.report.sections[0].confidentShare === 1)
}
{
  const flat = Array.from({ length: 24 }, (_, k) => note(1 + 0.5 * k, 440 + (k % 2) * 2, 0.9, 70, BANDS[k % 3]))
  const r = plan({ onsets: flat })
  check('flat pitch: confident but flat pitches (under 2 semitones) use the tilt fallback (flat_pitch)', r.report.sections[0].fallback && r.report.sections[0].fallbackReason === 'flat_pitch' && r.report.sections[0].mode === 'tilt', JSON.stringify(r.report.sections[0]))
}
{
  const noData = Array.from({ length: 24 }, (_, k) => note(1 + 0.5 * k, 300 + 20 * k, 0.1))
  const r = plan({ onsets: noData })
  check('no pitch and no band data: the section is skipped with a reason and no effects', r.effects.length === 0 && r.report.sections[0].status === 'skipped' && /band/.test(r.report.sections[0].reason) && r.status === 'no_playable_sections', `${r.status} ${r.report.sections[0].reason}`)
  const few = plan({ onsets: scale.slice(0, 5) })
  check('too few onsets (5 of 8 needed): skipped, no effects', few.effects.length === 0 && few.report.sections[0].status === 'skipped' && /at least 8/.test(few.report.sections[0].reason))
}

// =========================================================================================================
// 4. rigs: insufficient fast lights, and lights that must never be driven
// =========================================================================================================
for (const [name, rig] of [
  ['1 strip + LIFX + cloud bulb + plug', [light('a', { x: 1 }), LIFX, CLOUD_BULB, PLUG]],
  ['no lights', []],
  ['2 strips but one is not in the show', [light('a', { x: 1 }), light('b', { x: 2, inShow: false })]],
  ['LIFX only', [LIFX, { ...LIFX, id: 'lifx2' }]],
  ['2 cloud strips', [light('a', { x: 1, transportType: 'cloud_iot' }), light('b', { x: 2, transportType: 'cloud_iot' })]],
] as Array<[string, Light[]]>) {
  const r = plan({ onsets: scale, lights: rig })
  check(`insufficient rig (${name}): not ok, status insufficient_rig, no effects, reason names the need`, !r.ok && r.status === 'insufficient_rig' && r.effects.length === 0 && /at least 2 fast local lights/.test(r.reason) && r.notes.length === 0 && r.claimed.length === 0, `${r.status} ${r.reason}`)
}
const mixedRig: Light[] = [
  light('a', { x: 1 }),
  light('b', { x: 2 }),
  light('white', { type: LightType.GoveeStripWhite, entityId: 'light.h6199_white', x: 3 }),
  light('out', { x: 4, inShow: false }),
  LIFX,
  CLOUD_BULB,
  light('cloudstrip', { x: 5, transportType: 'cloud_iot' }),
  PLUG,
  light('relaystrip', { x: 6, transportType: 'relay_switch' }),
  light('seg', { x: 6.5, entityId: 'light.h6176_strip_segment_003' }),
]
const mixed = plan({ onsets: scale, lights: mixedRig })
const reasonOf = (r: PianoKeysResult, id: string) => r.excluded.find(e => e.lightId === id)?.reason ?? ''
check('mixed rig: the stage is exactly the two plain in-show local strips', mixed.ok && mixed.stage.map(s => s.lightId).join() === 'a,b', mixed.stage.map(s => s.lightId).join())
check('mixed rig: effects only ever touch the stage lights', predicates.onlyLights(mixed.effects, new Set(['a', 'b'])) && mixed.effects.length > 0)
check('mixed rig: the not-in-show light is excluded for that reason', /Not in show/.test(reasonOf(mixed, 'out')), reasonOf(mixed, 'out'))
check('mixed rig: the white-only strip is excluded for that reason', /White-only/.test(reasonOf(mixed, 'white')), reasonOf(mixed, 'white'))
check('mixed rig: LIFX is excluded as a slow light', /Slow light/.test(reasonOf(mixed, 'lifx')), reasonOf(mixed, 'lifx'))
check('mixed rig: the cloud bulb is excluded as cloud-only', /Cloud-only/.test(reasonOf(mixed, 'cloudbulb')), reasonOf(mixed, 'cloudbulb'))
check('mixed rig: a strip forced to cloud_iot is excluded as cloud-only', /Cloud-only/.test(reasonOf(mixed, 'cloudstrip')), reasonOf(mixed, 'cloudstrip'))
check('mixed rig: the plug is excluded as a plug or switch', /plug or switch/i.test(reasonOf(mixed, 'plug')), reasonOf(mixed, 'plug'))
check('mixed rig: a strip forced to relay_switch is excluded as a relay', /Relay switch/.test(reasonOf(mixed, 'relaystrip')), reasonOf(mixed, 'relaystrip'))
check('mixed rig: a per-segment cloud entity is excluded for that reason', /segment/i.test(reasonOf(mixed, 'seg')), reasonOf(mixed, 'seg'))
check('mixed rig: every one of the 8 other lights is listed with a reason', mixed.excluded.length === 8 && mixed.excluded.every(e => e.reason.length > 10))
check('mixed rig: slowAccent defaults to off, so LIFX has no cue', !mixed.effects.some(e => e.lightId === 'lifx'))
{
  const accent = plan({ onsets: scale, lights: mixedRig, slowAccent: true })
  const lifx = accent.effects.filter(e => e.lightId === 'lifx')
  check('slowAccent: LIFX gets one steady section-colour cue per section, no flashes, at least 1.5 s long', lifx.length === 1 && lifx[0].endTime - lifx[0].startTime >= SLOW_LIGHT_MIN_PULSE_SPACING && !lifx[0].parameters.pulseFlash && tagged(lifx[0]) && lifx[0].parameters.color!.r === RED.r)
  check('slowAccent: cloud lamps, plugs and the other lights still get nothing', predicates.onlyLights(accent.effects, new Set(['a', 'b', 'lifx'])))
  const tight = plan({ onsets: scale, lights: mixedRig, slowAccent: true, callCeiling: 1 })
  check('slowAccent: a budget with no room drops the accent with a warning', !tight.effects.some(e => e.lightId === 'lifx') && tight.report.warnings.some(w => /slow-light accents/.test(w)))
}
{
  const roles = pianoKeysRoles(mixedRig)
  check('pianoKeysRoles: lists the slow LIFX light for the accent', roles.slow.map(l => l.id).join() === 'lifx')
}

// =========================================================================================================
// 5. dense onset stream: min gap, rates, ceiling, calm half rate
// =========================================================================================================
const rd = mulberry32(5)
const dense: PianoKeysOnset[] = Array.from({ length: 380 }, (_, k) => note(1 + 0.05 * k, 261.63 * 2 ** ((k % 12) / 12), 0.8, 10 + Math.round(rd() * 90)))
const G = DEFAULT_PIANO_KEYS_LIMITS
check('limits: min gap, per-light rate and total rates come from the shared constants', G.minGapSec === PULSE_DEFAULTS.minGap && G.maxNotesPerSecPerLight === PULSE_DEFAULTS.maxRate && G.maxNotesPerSecTotal.groove === PULSE_DEFAULTS.maxRate && G.maxNotesPerSecTotal.peak === PIANO_KEYS_PEAK_RATE && G.maxNotesPerSecPerLight * 2 <= TRANSPORT_CALL_CEILING.local_lan.calls)
const groove = plan({ onsets: dense, sections: [section(0, 30, 'groove')] })
check('dense groove: kept notes are at least the min gap apart on every light', predicates.minGap(groove.effects, G.minGapSec) && flashesOf(groove).length > 0)
check('dense groove: no light plays more than 4 notes in any second', predicates.perLightRate(groove.effects, G.maxNotesPerSecPerLight))
check('dense groove: the whole stage plays at most 4 notes in any second', predicates.totalRate(groove.effects, G.maxNotesPerSecTotal.groove))
check('dense groove: the stage reaches 4 notes per second (the cap, not less)', groove.report.totals.peakNotesTotalPerSec === 4, String(groove.report.totals.peakNotesTotalPerSec))
check('dense groove: calls per light stay under the LAN ceiling per second', predicates.callsPerLightPerSec(groove.effects) <= TRANSPORT_CALL_CEILING.local_lan.calls / TRANSPORT_CALL_CEILING.local_lan.windowSec)
check('dense groove: dropped notes are counted per reason and add up (qualifying = kept + dropped)', (() => {
  const t = groove.report.totals
  return t.qualifying === 380 && t.kept + t.dropped === t.qualifying && t.droppedBy.min_gap + t.droppedBy.light_rate + t.droppedBy.total_rate + t.droppedBy.budget + t.droppedBy.reserved === t.dropped && t.droppedBy.total_rate > 0 && groove.droppedNotes.length === t.dropped
})(), JSON.stringify(groove.report.totals.droppedBy))
check('dense groove: report peaks match the independent measurement', groove.report.totals.peakCallsPerLightPerSec === predicates.callsPerLightPerSec(groove.effects) && groove.report.totals.peakNotesPerLightPerSec <= G.maxNotesPerSecPerLight)
check('dense groove: the strongest notes are kept first (every dropped note is weaker than the median kept note or tied by rate)', (() => {
  const keptStrengths = groove.notes.map(n => n.strength).sort((a, b) => a - b)
  return keptStrengths[Math.floor(keptStrengths.length / 2)] > 50
})())
// min gap only: two strongest notes 0.05 s apart on the same strip are thinned to the stronger
{
  const pair = [
    ...Array.from({ length: 10 }, (_, k) => note(1 + k * 1.0, 261.63 + 0 * k, 0.8, 60)),
    note(11.0, 261.63, 0.8, 60), note(11.05, 261.63, 0.8, 90), note(11.4, 523.25, 0.8, 60), note(12.0, 523.25, 0.8, 60),
  ]
  const r = plan({ onsets: pair })
  const at11 = flashesOf(r).filter(e => e.startTime >= 10.99 && e.startTime <= 11.1)
  check('min gap: two notes 0.05 s apart on one strip keep only the stronger (11.05)', at11.length === 1 && near(at11[0].startTime, 11.05, 1e-3), at11.map(e => e.startTime).join())
  check('min gap: the thinned note is counted as min_gap', r.report.totals.droppedBy.min_gap >= 1 && r.droppedNotes.some(d => near(d.time, 11.0, 1e-3) && d.reason === 'min_gap'))
}
// peak takes 6 per second in total, but a light never takes more than 4
const peak = plan({ onsets: dense, sections: [section(0, 30, 'peak')] })
check('dense peak: the stage takes more than 4 and at most 6 notes per second', peak.report.totals.peakNotesTotalPerSec > 4 && peak.report.totals.peakNotesTotalPerSec <= PIANO_KEYS_PEAK_RATE && predicates.totalRate(peak.effects, PIANO_KEYS_PEAK_RATE), String(peak.report.totals.peakNotesTotalPerSec))
check('dense peak: no light takes more than 4 notes per second', predicates.perLightRate(peak.effects, G.maxNotesPerSecPerLight) && predicates.minGap(peak.effects, G.minGapSec))
// one strip hammered at 5 notes per second in a peak section: the stage cap (6) would allow it, the per-light cap (4) must not
{
  const low = Array.from({ length: 30 }, (_, k) => note(1 + 0.2 * k, 261.63, 0.8, 80))
  const others = [349.23, 392, 440, 466.16, 523.25, 587.33].map((hz, k) => note(8 + k * 1.5, hz, 0.8, 80))
  const r = plan({ onsets: [...low, ...others], sections: [section(0, 30, 'peak')] })
  const perLight = timesBy(r.effects, e => !!e.parameters.pulseFlash)
  const busiest = Math.max(...[...perLight.values()].map(maxInWindow))
  check('per-light cap: a strip hammered at 5 notes per second in a peak section keeps at most 4 in any second', busiest === G.maxNotesPerSecPerLight && predicates.perLightRate(r.effects, G.maxNotesPerSecPerLight), String(busiest))
  check('per-light cap: the notes it removed are counted as light_rate', r.report.totals.droppedBy.light_rate > 0, JSON.stringify(r.report.totals.droppedBy))
}
// calm half rate
const calm = plan({ onsets: dense, sections: [section(0, 30, 'calm')] })
const calmFull = plan({ onsets: dense, sections: [section(0, 30, 'calm')], calmHalfRate: false })
check('calm: the whole stage takes at most 2 notes per second (half of the groove rate)', predicates.totalRate(calm.effects, G.maxNotesPerSecTotal.calm / 2) && calm.report.totals.peakNotesTotalPerSec === 2, String(calm.report.totals.peakNotesTotalPerSec))
check('calm: no light takes more than 2 notes per second', predicates.perLightRate(calm.effects, G.maxNotesPerSecPerLight / 2))
check('calm: it keeps about half of what a groove section keeps', calm.report.totals.kept <= Math.ceil(groove.report.totals.kept / 2) + 1 && calm.report.totals.kept >= Math.floor(groove.report.totals.kept / 2) - 1, `${calm.report.totals.kept} vs ${groove.report.totals.kept}`)
check('calm: with calmHalfRate off it keeps what a groove section keeps', calmFull.report.totals.kept === groove.report.totals.kept && calmFull.report.totals.peakNotesTotalPerSec === 4)
// call ceiling
{
  const free = plan({ onsets: dense })
  const tightCeiling = Math.floor(free.effects.length / 2)
  const tight = plan({ onsets: dense, callCeiling: tightCeiling })
  check('ceiling: the cues never exceed the call ceiling', predicates.underCeiling(tight.effects, tightCeiling) && tight.report.totals.calls <= tightCeiling && tight.effects.length > tightCeiling - 5, `${tight.effects.length} of ${tightCeiling}`)
  check('ceiling: the budget drops are counted and the weakest kept notes go first', (() => {
    const budget = tight.droppedNotes.filter(d => d.reason === 'budget')
    const minKept = Math.min(...tight.notes.map(n => n.strength))
    return budget.length > 0 && tight.report.totals.droppedBy.budget === budget.length && Math.max(...budget.map(d => d.strength)) <= minKept
  })(), `${tight.report.totals.droppedBy.budget} dropped`)
  const exact = plan({ onsets: dense, callCeiling: free.effects.length })
  check('ceiling: a ceiling equal to the free run drops nothing for the budget', exact.report.totals.droppedBy.budget === 0 && exact.effects.length === free.effects.length)
  const minusOne = plan({ onsets: dense, callCeiling: free.effects.length - 1 })
  check('ceiling: one call fewer drops at least one note and fits', minusOne.report.totals.droppedBy.budget >= 1 && minusOne.effects.length <= free.effects.length - 1)
  const none = plan({ onsets: dense, callCeiling: 0 })
  check('ceiling: a ceiling of 0 writes nothing and says why', none.effects.length === 0 && none.status === 'no_budget' && /call budget/.test(none.reason) && !none.ok)
  check('pianoKeysCallBudget: the shared pulse ceiling minus the base calls, never negative', pianoKeysCallBudget(134, 0) === pulseCallCeiling(134, 'sparse') && pianoKeysCallBudget(134, 300) === pulseCallCeiling(134, 'sparse') - 300 && pianoKeysCallBudget(134, 1e9) === 0 && pianoKeysCallBudget(134, 0, 'sparse', true) > pianoKeysCallBudget(134, 0))
}

// =========================================================================================================
// 6. determinism and input immutability
// =========================================================================================================
{
  const a = JSON.stringify(plan({ onsets: [...lowConf, ...confidentB], sections: twoSections }))
  const b = JSON.stringify(plan({ onsets: [...lowConf, ...confidentB], sections: twoSections }))
  check('deterministic: two runs give byte-identical output (cues, ids, report, notes)', a === b && a.length > 1000, `${a.length}`)
  const shuffled = [...dense].map((o, i) => ({ o, k: mulberry32(i + 3)() })).sort((x, y) => x.k - y.k).map(e => e.o)
  check('deterministic: the onset order of the input does not change the output', JSON.stringify(plan({ onsets: dense })) === JSON.stringify(plan({ onsets: shuffled })))
  {
    const multi = [...lowConf, ...confidentB]
    const reordered = [...multi].map((o, i) => ({ o, k: mulberry32(i + 41)() })).sort((x, y) => x.k - y.k).map(e => e.o)
    check('deterministic: the onset order does not matter across several sections either', reordered.some((o, i) => o !== multi[i]) && JSON.stringify(plan({ onsets: multi, sections: twoSections })) === JSON.stringify(plan({ onsets: reordered, sections: twoSections })))
  }
  check('deterministic: ids come from newId in cue order and are unique', (() => { const r = plan({ onsets: ostinato, sections: [section(0, 40, 'groove')] }); return new Set(r.effects.map(e => e.id)).size === r.effects.length && ids(r).startsWith('pk_1,pk_2,pk_3') })())
  check('input is deep-frozen in every plan() call and the planner still returns a result (it never writes to its input)', plan({ onsets: dense }).effects.length > 0)
}

// =========================================================================================================
// 7. cue shape: tags, palette, brightness, tiling, build-up ramp
// =========================================================================================================
{
  const sections = [section(0, 20, 'groove', 0, 'A'), section(20, 40, 'peak', 1, 'B')]
  const onsets = [...Array.from({ length: 30 }, (_, k) => note(1 + 0.6 * k, [392, 440, 466.16][k % 3], 0.8, 30 + (k * 7) % 70)), ...Array.from({ length: 30 }, (_, k) => note(21 + 0.6 * k, [392, 440, 466.16][k % 3], 0.8, 30 + (k * 11) % 70))]
  const r = plan({ onsets, sections })
  check('shape: every effect is a colour cue tagged visualConcept, none carries pulseLock', r.effects.length > 0 && r.effects.every(e => e.type === EffectType.Color && tagged(e) && !e.parameters.pulseLock))
  check('shape: flashes carry pulseFlash with transition 0; decay and rest cues do not', flashesOf(r).every(e => e.parameters.transition === 0) && r.effects.filter(e => !e.parameters.pulseFlash).every(e => e.parameters.pulseFlash === undefined))
  check('shape: only the two palette colours are used (zero off-palette)', r.effects.every(e => PALETTE.some(c => c.r === e.parameters.color!.r && c.g === e.parameters.color!.g && c.b === e.parameters.color!.b)))
  check('shape: section A is red (group 0) and section B green (group 1)', r.effects.filter(e => e.startTime < 18).every(e => e.parameters.color!.r === RED.r) && r.effects.filter(e => e.startTime >= 20).every(e => e.parameters.color!.g === GREEN.g))
  check(`shape: flash brightness is in [${PIANO_KEYS_BRIGHTNESS_MIN}, ${PIANO_KEYS_BRIGHTNESS_MAX}] and above the rest level by at least 10`, flashesOf(r).every(e => e.parameters.brightness! >= PIANO_KEYS_BRIGHTNESS_MIN && e.parameters.brightness! <= PIANO_KEYS_BRIGHTNESS_MAX) && r.notes.every(n => n.brightness >= PULSE_REST_BRIGHTNESS[r.report.sections[n.sectionIndex].tier] + 10))
  check('shape: decay cues rest at the tier brightness with a transition of at most sustainSec', r.effects.filter(e => !e.parameters.pulseFlash && e.parameters.transition !== undefined).every(e => e.parameters.transition! > 0 && e.parameters.transition! <= PIANO_KEYS_SUSTAIN_SEC + 1e-9) && r.effects.filter(e => !e.parameters.pulseFlash).every(e => e.startTime < 20 ? e.parameters.brightness === PULSE_REST_BRIGHTNESS.groove : e.parameters.brightness === PULSE_REST_BRIGHTNESS.peak))
  {
    // the weakest note flashes at the tier's floor (rest + 10, at least 35) and the strongest at 100: 35 calm, 40 groove, 50 peak
    const tiers: PianoKeysSection['tier'][] = ['calm', 'groove', 'peak']
    const secs = tiers.map((tier, i) => section(i * 10, i * 10 + 10, tier, 0, tier))
    const ons = tiers.flatMap((_, i) => Array.from({ length: 12 }, (_, k) => note(i * 10 + 0.3 + 0.7 * k * (i === 0 ? 1.2 : 1) * 0.9, [392, 440, 466.16][k % 3], 0.8, k === 0 ? 0 : 100)))
    const f = plan({ onsets: ons, sections: secs, duration: 60 })
    const flashBrightness = (n: { time: number; lightId: string }) => flashesOf(f).find(e => e.lightId === n.lightId && near(e.startTime, n.time, 1e-3))?.parameters.brightness
    const weakest = f.notes.filter(n => n.strength === 0).map(flashBrightness)
    const strongest = f.notes.filter(n => n.strength === 100).map(flashBrightness)
    check('brightness: the notes report the brightness their flash cue has', f.notes.every(n => flashBrightness(n) === n.brightness))
    check('brightness: the weakest note of a calm, groove and peak section flashes at its floor (35, 40, 50)', weakest.join() === '35,40,50', weakest.join())
    check('brightness: the strongest notes flash at 100', strongest.length > 20 && strongest.every(b => b === PIANO_KEYS_BRIGHTNESS_MAX))
  }
  check('shape: a stronger note is never dimmer than a weaker one in the same section', (() => {
    const a = r.notes.filter(n => n.sectionIndex === 0)
    return a.every(x => a.every(y => x.strength <= y.strength || x.brightness >= y.brightness))
  })())
  check('shape: the cues of a light never overlap and every cue has a positive length', predicates.noOverlap(r.effects))
  check('shape: the cues tile each claimed span without a gap (opening rest, flash, decay, ... up to the limit)', r.claimed.length > 0 && r.claimed.every(span => {
    const mine = r.effects.filter(e => e.lightId === span.lightId && e.startTime >= span.startTime - 1e-6 && e.startTime < span.endTime - 1e-6).sort((a, b) => a.startTime - b.startTime)
    return mine.length > 0 && near(mine[0].startTime, span.startTime, 1e-3) && near(mine[mine.length - 1].endTime, span.endTime, 1e-3) && mine.every((e, i) => i === 0 || near(e.startTime, mine[i - 1].endTime, 1e-3))
  }))
  const ramp = Math.max(4 * (60 / BPM), 2)
  check('build-up: the section before a peak stops one bar (at least 2 s) early; no cue or claim reaches into the ramp', (() => {
    const aCues = r.effects.filter(e => e.startTime < 20)
    return near(r.report.sections[0].limitTime, 20 - ramp, 1e-3) && aCues.every(e => e.endTime <= 20 - ramp + 1e-3) && r.claimed.filter(c => c.sectionIndex === 0).every(c => near(c.endTime, 20 - ramp, 1e-3))
  })(), String(r.report.sections[0].limitTime))
  check('build-up: the peak section itself plays to its end', near(r.report.sections[1].limitTime, 40, 1e-3))
  const noColor = plan({ onsets: scale, sectionColors: new Map() })
  check('palette: a section group without a colour uses the fallback colour and warns', noColor.effects.every(e => e.parameters.color!.r === FALLBACK.r) && noColor.report.warnings.some(w => /no palette colour/.test(w)))
}

// =========================================================================================================
// 8. metrics
// =========================================================================================================
check('spearman: the textbook example [1..5] vs [5,6,7,8,7] is 8 / sqrt(95)', near(spearman([1, 2, 3, 4, 5], [5, 6, 7, 8, 7])!, 8 / Math.sqrt(95), 1e-9))
check('spearman: perfect, inverse and constant lists; under 3 pairs is null', spearman([1, 2, 3, 4], [10, 20, 30, 40]) === 1 && spearman([1, 2, 3, 4], [4, 3, 2, 1]) === -1 && spearman([1, 2, 3], [5, 5, 5]) === null && spearman([1, 2], [1, 2]) === null)
check('averageRanks: ties share the mean rank', averageRanks([10, 20, 20, 30]).join() === '1,2.5,2.5,4')
{
  const stageIds = scaleRun.stage.map(s => s.lightId)
  const m = scorePianoKeys({ onsets: scale, effects: scaleRun.effects, stageLightIds: stageIds })
  check('metrics: the 12-note scale over 3 strips has rho 0.946 (ties in 3 bins), coverage 1, cued share 1, and passes', m.rho !== null && near(m.rho, 0.946, 1e-3) && m.coverage.mean === 1 && m.coverage.overall === 1 && m.cuedShare === 1 && m.pass && m.notes.confidentMatched === 12, JSON.stringify(m))
  check('metrics: the verdict says in plain words that the pitch order reads correctly', /Pitch order reads correctly/.test(m.verdict) && /all of its 3 strips/.test(m.verdict) && /100% of the confident notes/.test(m.verdict), m.verdict)
  const reversed = scorePianoKeys({ onsets: scale, effects: scaleRun.effects, stageLightIds: [...stageIds].reverse() })
  check('metrics (corrupted): the strips in reverse register order give rho -0.946, fail, and the verdict says the strips do not follow pitch', reversed.rho !== null && near(reversed.rho, -0.946, 1e-3) && !reversed.pass && /do not follow pitch/.test(reversed.verdict))
  const collapsed = scorePianoKeys({ onsets: scale, effects: scaleRun.effects.map(e => ({ ...e, lightId: 'mike' })), stageLightIds: stageIds })
  check('metrics (corrupted): everything on one strip has no judgeable order, coverage 1/3, and fails', collapsed.rho === null && collapsed.coverage.mean !== null && near(collapsed.coverage.mean, 0.333, 1e-3) && !collapsed.pass && /Only 33%/.test(collapsed.verdict), collapsed.verdict)
  const rr = mulberry32(9)
  const shuffledIds = scaleRun.effects.map(e => ({ ...e, lightId: stageIds[Math.floor(rr() * 3)] }))
  const randomised = scorePianoKeys({ onsets: scale, effects: shuffledIds, stageLightIds: stageIds })
  check('metrics (corrupted): random strips for the same notes land below the 0.70 target', randomised.rho !== null && randomised.rho < PIANO_KEYS_RHO_TARGET && !randomised.pass, String(randomised.rho))
  const onlyHalf = scorePianoKeys({ onsets: scale, effects: scaleRun.effects.filter(e => e.startTime < 3), stageLightIds: stageIds })
  check('metrics: cued share counts the confident notes that got no flash', onlyHalf.cuedShare !== null && onlyHalf.cuedShare < 0.6 && onlyHalf.notes.confident === 12)
  const none = scorePianoKeys({ onsets: scale, effects: [], stageLightIds: stageIds })
  check('metrics: no flashes means nothing to judge, not a pass', none.rho === null && !none.pass && /nothing to judge/.test(none.verdict))
  const windowed = scorePianoKeys({ onsets: scale, effects: scaleRun.effects, stageLightIds: stageIds, from: 1, to: 3 })
  check('metrics: from/to limit the notes and the cues', windowed.notes.inWindow === 5 && windowed.notes.flashes === 5)
  check('metrics: coverage is per section (one entry per section that has cues)', (() => {
    const r = plan({ onsets: [...lowConf, ...confidentB], sections: twoSections })
    const mm = scorePianoKeys({ onsets: [...lowConf, ...confidentB], effects: r.effects, stageLightIds: r.stage.map(s => s.lightId), sections: twoSections })
    return mm.coverage.sections.length === 2 && mm.coverage.sections.every(s => s.registersUsed === 3 && s.share === 1)
  })())
  check('metrics: notes without a confident pitch are not part of rho (tilt section A: rho only from confident notes)', (() => {
    const r = plan({ onsets: lowConf, sections: [section(0, 20, 'groove')] })
    const mm = scorePianoKeys({ onsets: lowConf, effects: r.effects, stageLightIds: r.stage.map(s => s.lightId) })
    return mm.notes.confident === 6 && mm.rhoNotes === 6
  })())
}

// =========================================================================================================
// 9. the predicates reject corrupted shows (mutation proof of the checks themselves)
// =========================================================================================================
{
  const good = scaleRun.effects
  const plugCue: Effect = { ...good[0], id: 'x1', lightId: 'plug' }
  check('predicate rejects: a cue on a plug or cloud lamp', !predicates.onlyLights([...good, plugCue], new Set(STAGE_IDS)) && predicates.onlyLights(good, new Set(STAGE_IDS)))
  const tooClose: Effect[] = [{ ...good.find(e => e.parameters.pulseFlash)!, id: 'a' }, { ...good.find(e => e.parameters.pulseFlash)!, id: 'b', startTime: good.find(e => e.parameters.pulseFlash)!.startTime + 0.05 }]
  check('predicate rejects: two flashes 0.05 s apart on one light', !predicates.minGap(tooClose, 0.15) && predicates.minGap(good, 0.15))
  const burst: Effect[] = Array.from({ length: 5 }, (_, i) => ({ ...good.find(e => e.parameters.pulseFlash)!, id: `b${i}`, startTime: 2 + i * 0.2, endTime: 2.1 + i * 0.2 }))
  check('predicate rejects: 5 notes on one light inside one second (cap 4) and 5 across the stage', !predicates.perLightRate(burst, 4) && !predicates.totalRate(burst, 4) && predicates.totalRate(burst.slice(0, 4), 4))
  check('predicate rejects: more cues than the ceiling', !predicates.underCeiling(good, good.length - 1) && predicates.underCeiling(good, good.length))
  const overlap: Effect[] = [good[0], { ...good[0], id: 'o', startTime: good[0].startTime + 0.01 }]
  check('predicate rejects: overlapping cues on one light', !predicates.noOverlap(overlap) && predicates.noOverlap(good))
}

// =========================================================================================================
// 11. fix round, the pure core: binByQuantile edge cases, reserved windows, NaN input, tie-breakers, too_few_confident, pitched-only rho
// =========================================================================================================
{
  const GAP = 0.05 / 12 // PIANO_KEYS_CLUSTER_SEMITONES in log2 units
  const binsOk = (values: number[], bins: number, out: number[]) => out.length === values.length && out.every(b => Number.isInteger(b) && b >= 0 && b < Math.max(1, Math.floor(Number.isFinite(bins) ? bins : 1)))
  const orderOk = (values: number[], out: number[]) => values.every((a, i) => values.every((b, j) => !(Number.isFinite(a) && Number.isFinite(b) && a < b) || out[i] <= out[j]))
  const usedBins = (out: number[]) => new Set(out).size
  const attempt = (fn: () => number[]): { out: number[]; error: string } => {
    try { return { out: fn(), error: '' } } catch (error) { return { out: [], error: String(error) } }
  }

  // ---- B1 (b): as many clusters as strips, with skewed counts, must still light every strip (the edge strip was left dark) ----
  check('fix/bins: [1 x6, 2, 3] over 3 strips puts the lone high clusters on strips 1 and 2 (the edge strip is not left dark)', JSON.stringify(binByQuantile([1, 1, 1, 1, 1, 1, 2, 3], 3, GAP)) === '[0,0,0,0,0,0,1,2]', JSON.stringify(binByQuantile([1, 1, 1, 1, 1, 1, 2, 3], 3, GAP)))
  check('fix/bins: the mirror image [1, 2, 3 x6] puts them on 0, 1, 2', JSON.stringify(binByQuantile([1, 2, 3, 3, 3, 3, 3, 3], 3, GAP)) === '[0,1,2,2,2,2,2,2]', JSON.stringify(binByQuantile([1, 2, 3, 3, 3, 3, 3, 3], 3, GAP)))
  check('fix/bins: a heavy middle cluster ([1, 2 x6, 3]) still gives 0, 1, 2', JSON.stringify(binByQuantile([1, 2, 2, 2, 2, 2, 2, 3], 3, GAP)) === '[0,1,1,1,1,1,1,2]', JSON.stringify(binByQuantile([1, 2, 2, 2, 2, 2, 2, 3], 3, GAP)))
  check('fix/bins: more clusters than strips with skewed counts ([1 x10, 2, 3, 4, 5] over 3) uses all 3 strips, in order', (() => {
    const v = [...Array(10).fill(1), 2, 3, 4, 5]
    const out = binByQuantile(v, 3, GAP)
    return binsOk(v, 3, out) && orderOk(v, out) && usedBins(out) === 3
  })())
  check('fix/bins: 600 random songs (1 to 8 pitch levels, skewed counts, 1 to 6 strips): in range, never out of order, and every strip used whenever there are notes for it', (() => {
    const rnd = mulberry32(7)
    for (let trial = 0; trial < 600; trial++) {
      const levels = 1 + Math.floor(rnd() * 8)
      const bins = 1 + Math.floor(rnd() * 6)
      const values: number[] = []
      for (let l = 0; l < levels; l++) {
        const n = 1 + Math.floor(rnd() * (rnd() < 0.5 ? 3 : 14))
        for (let k = 0; k < n; k++) values.push(1 + l * 0.25 + (rnd() - 0.5) * 0.001)
      }
      for (let i = values.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [values[i], values[j]] = [values[j], values[i]] }
      const { out, error } = attempt(() => binByQuantile(values, bins, GAP))
      if (error) { console.error('  trial', trial, error); return false }
      if (!binsOk(values, bins, out) || !orderOk(values, out) || usedBins(out) !== Math.min(bins, values.length)) { console.error('  trial', trial, JSON.stringify({ values, bins, out })); return false }
    }
    return true
  })())

  // ---- B1 (a): a cluster whose neighbouring steps are all below 1e-12 cannot be cut: no throw (cut was -1) ----
  check('fix/bins: a cluster that cannot be cut (steps under 1e-12) does not throw and stays in range', (() => {
    const cases: Array<[number[], number]> = [[[1, 1 + 1e-13, 1 + 2e-13, 5, 9], 5], [[3, 3, 3, 3, 3, 3, 3, 3], 4], [[1, 1, 1, 1 + 1e-13], 3], [[2, 2 + 1e-14, 7, 7 + 1e-14, 7 + 2e-14, 12], 6]]
    return cases.every(([values, bins]) => {
      const { out, error } = attempt(() => binByQuantile(values, bins, GAP))
      return error === '' && binsOk(values, bins, out) && orderOk(values, out)
    })
  })())
  check('fix/bins: zero, negative, fractional and non-finite strip counts give all zeros (no throw)', [0, -2, 1, 0.4, NaN, Infinity, -Infinity].every(bins => {
    const { out, error } = attempt(() => binByQuantile([1, 2, 3, 4], bins, GAP))
    return error === '' && out.length === 4 && out.every(b => b === 0)
  }))
  check('fix/bins: NaN and Infinity values take bin 0 and leave the finite values binned as without them', (() => {
    const { out, error } = attempt(() => binByQuantile([1, NaN, 2, Infinity, 3, -Infinity], 3, GAP))
    const clean = binByQuantile([1, 2, 3], 3, GAP)
    return error === '' && out[0] === clean[0] && out[2] === clean[1] && out[4] === clean[2] && out[1] === 0 && out[3] === 0 && out[5] === 0
  })())
  check('fix/bins: an empty list gives an empty list', binByQuantile([], 3, GAP).length === 0)

  // ---- B2 core: reserved windows (the planner's opening accent, dark rests, a neighbour's scene) stay free of concept cues ----
  const notes24 = Array.from({ length: 24 }, (_, k) => note(1 + k * 0.75, [392, 440, 523][k % 3]))
  const peakOf = (extra: Partial<PianoKeysInput> = {}) => plan({ sections: [section(0, 20, 'peak')], onsets: notes24, ...extra })
  const free = peakOf()
  const held = peakOf({ reserved: [{ lightId: 'mike', startTime: 5, endTime: 8 }, { lightId: 'alpha', startTime: 0, endTime: 1.5 }] })
  const hits = (r: PianoKeysResult, lightId: string, from: number, to: number) => r.effects.filter(e => e.lightId === lightId && e.startTime < to - EPS && e.endTime > from + EPS)
  check('fix/reserved: without a reserved window the middle strip plays inside 5 to 8 s (so the test is not vacuous)', hits(free, 'mike', 5, 8).length > 0 && free.report.totals.droppedBy.reserved === 0)
  check('fix/reserved: with it, no cue of that strip touches the window (flash, decay or rest) and the other strip keeps its 0 to 1.5 s free', hits(held, 'mike', 5, 8).length === 0 && hits(held, 'alpha', 0, 1.5).length === 0, JSON.stringify(hits(held, 'mike', 5, 8).map(e => [e.startTime, e.endTime])))
  check('fix/reserved: the claimed spans keep out of the window too (the planner keeps its cue there)', held.claimed.filter(c => c.lightId === 'mike').every(c => c.endTime <= 5 + EPS || c.startTime >= 8 - EPS) && held.claimed.filter(c => c.lightId === 'alpha').every(c => c.startTime >= 1.5 - EPS), JSON.stringify(held.claimed))
  check('fix/reserved: the notes in the window are dropped as "reserved" and counted, per section and in the totals', held.report.totals.droppedBy.reserved >= 1 && held.droppedNotes.some(d => d.reason === 'reserved' && d.time >= 5 && d.time < 8) && held.report.sections[0].droppedBy.reserved === held.report.totals.droppedBy.reserved && held.report.totals.kept + held.report.totals.dropped === held.report.totals.qualifying, JSON.stringify(held.report.totals))
  check('fix/reserved: the same strip plays exactly as before outside the window', (() => {
    const times = (r: PianoKeysResult) => flashesOf(r).filter(e => e.lightId === 'mike').map(e => e.startTime)
    const outside = (t: number) => t < 5 - EPS || t >= 8 - EPS
    return JSON.stringify(times(held)) === JSON.stringify(times(free).filter(outside)) && times(held).length > 0
  })())
  check('fix/reserved: no strip overlaps itself, and every cue keeps the concept tags', predicates.noOverlap(held.effects) && held.effects.every(tagged))
  check('fix/reserved: windows that are not finite, empty, reversed or for an unknown light are ignored (the same show as none)', JSON.stringify(peakOf({ reserved: [{ lightId: 'mike', startTime: NaN, endTime: 3 }, { lightId: 'mike', startTime: 9, endTime: 9 }, { lightId: 'mike', startTime: 12, endTime: 11 }, { lightId: 'nobody', startTime: 2, endTime: 6 }] }).effects) === JSON.stringify(free.effects))
  check('fix/reserved: a window that covers a strip\'s whole section leaves it silent but the others play', (() => {
    const r = peakOf({ reserved: [{ lightId: 'mike', startTime: -1, endTime: 99 }] })
    return r.ok && hits(r, 'mike', 0, 20).length === 0 && hits(r, 'zulu', 0, 20).length > 0 && hits(r, 'alpha', 0, 20).length > 0
  })())
  check('fix/reserved: the planner stays byte-identical across runs with reserved windows and any note order', (() => {
    const reserved = [{ lightId: 'mike', startTime: 5, endTime: 8 }, { lightId: 'zulu', startTime: 10, endTime: 12.5 }]
    const a = peakOf({ reserved })
    const b = peakOf({ reserved, onsets: [...notes24].reverse() })
    return JSON.stringify(a.effects) === JSON.stringify(b.effects) && JSON.stringify(a.claimed) === JSON.stringify(b.claimed)
  })())

  // ---- I4: NaN / Infinity input, tie-breakers, and the "too few confident" reason ----
  const cleanRun = Array.from({ length: 12 }, (_, k) => note(1 + k * 0.6, [392, 440, 494, 523, 587, 659][k % 6]))
  const junk: PianoKeysOnset[] = [
    note(8.2, 440, NaN, NaN, { bassStrength: Infinity, midStrength: NaN, highStrength: -Infinity }),
    note(8.5, Infinity, Infinity, Infinity),
    note(8.8, -5, -Infinity, -Infinity),
    { time: 9.1, strength: NaN, pitchHz: NaN },
  ]
  const finiteEffects = (r: PianoKeysResult) => r.effects.every(e => Number.isFinite(e.startTime) && Number.isFinite(e.endTime) && Number.isFinite(e.parameters.brightness ?? 0) && Number.isFinite(e.parameters.transition ?? 0))
  const finiteReport = (r: PianoKeysResult) => Object.values(r.report.totals).every(v => typeof v !== 'number' || Number.isFinite(v)) && r.report.sections.every(s => [s.startTime, s.endTime, s.limitTime, s.confidentShare].every(Number.isFinite))
  const junkRun = plan({ onsets: [...cleanRun, ...junk] })
  check('fix/nan: onsets with NaN and Infinity in strength, pitch, confidence and band strengths do not throw, and every cue and count stays finite', junkRun.ok && finiteEffects(junkRun) && finiteReport(junkRun), JSON.stringify(junkRun.report.totals))
  check('fix/nan: the same show comes out for 6 shuffles of the onsets (junk included)', (() => {
    const rnd = mulberry32(99)
    const all = [...cleanRun, ...junk]
    const base = JSON.stringify([junkRun.effects, junkRun.notes, junkRun.droppedNotes])
    for (let s = 0; s < 6; s++) {
      const shuffled = [...all]
      for (let i = shuffled.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]] }
      const r = plan({ onsets: shuffled })
      if (JSON.stringify([r.effects, r.notes, r.droppedNotes]) !== base) return false
    }
    return true
  })())
  check('fix/nan: junk notes without a usable pitch never get a pitch strip, and the clean notes are played as without the junk', (() => {
    const without = plan({ onsets: cleanRun })
    const pitchOnly = (r: PianoKeysResult) => r.notes.filter(n => cleanRun.some(c => near(c.time, n.time)))
    return JSON.stringify(pitchOnly(junkRun).map(n => [n.time, n.lightId])) === JSON.stringify(without.notes.map(n => [n.time, n.lightId]))
  })())
  check('fix/ties: two onsets at the same time and strength on one strip: the one kept does not depend on the input order (lower pitch first)', (() => {
    const a = note(10, 440, 0.5, 70)
    const b = note(10, 441, 0.9, 70)
    const filler = Array.from({ length: 12 }, (_, k) => note(1 + k * 0.7, [392, 440, 523][k % 3]))
    const r1 = plan({ onsets: [...filler, a, b] })
    const r2 = plan({ onsets: [...filler, b, a] })
    const kept = (r: PianoKeysResult) => r.notes.filter(n => near(n.time, 10)).map(n => n.pitchHz)
    return JSON.stringify(r1.notes) === JSON.stringify(r2.notes) && JSON.stringify(r1.effects) === JSON.stringify(r2.effects) && kept(r1).length === 1 && kept(r1)[0] === 440 && r1.report.totals.droppedBy.min_gap >= 1
  })())
  const TILT_FILLER = (start: number) => Array.from({ length: 12 }, (_, k) => note(start + k * 2.4, 440, 0.1, 70, [{ bassStrength: 60, midStrength: 10, highStrength: 5 }, { bassStrength: 10, midStrength: 80, highStrength: 10 }, { bassStrength: 5, midStrength: 10, highStrength: 90 }][k % 3]))
  const BAND_PAIRS = {
    bassStrength: [{ bassStrength: 100, midStrength: 0, highStrength: 0 }, { bassStrength: 0, midStrength: 0, highStrength: 0 }],
    midStrength: [{ bassStrength: 60, midStrength: 90, highStrength: 0 }, { bassStrength: 60, midStrength: 0, highStrength: 0 }],
    highStrength: [{ bassStrength: 0, midStrength: 0, highStrength: 100 }, { bassStrength: 0, midStrength: 0, highStrength: 0 }]
  } as const
  for (const band of ['bassStrength', 'midStrength', 'highStrength'] as const) {
    check(`fix/ties: two simultaneous onsets equal in everything but ${band}, on two strips (band-tilt section), give the same cues for either input order`, (() => {
      const [lo, hi] = BAND_PAIRS[band]
      const a = note(9.5, 440, 0.1, 70, lo)
      const b = note(9.5, 440, 0.1, 70, hi)
      const filler = TILT_FILLER(1)
      const oneAtATime = { limits: { maxNotesPerSecTotal: { calm: 1, groove: 1, peak: 1 } } } // the whole-stage cap lets one of the two through: the tie-break picks which
      const r1 = plan({ onsets: [...filler, a, b], ...oneAtATime })
      const r2 = plan({ onsets: [...filler, b, a], ...oneAtATime })
      const regOf = (o: PianoKeysOnset) => plan({ onsets: [...filler, o] }).notes.find(n => near(n.time, 9.5))?.register
      return r1.report.sections[0].mode === 'tilt' && regOf(a) !== undefined && regOf(b) !== undefined && regOf(a) !== regOf(b) && r1.notes.filter(n => near(n.time, 9.5)).length === 1 && JSON.stringify(r1.effects) === JSON.stringify(r2.effects) && JSON.stringify(r1.notes) === JSON.stringify(r2.notes) && JSON.stringify(r1.droppedNotes) === JSON.stringify(r2.droppedNotes)
    })())
  }
  check('fix/nan: a NaN strength is the default 50 everywhere, so the cues equal those of the same onsets with strength 50 (also in the tie-break order)', (() => {
    const filler = Array.from({ length: 12 }, (_, k) => note(1 + k * 0.7, [392, 440, 523][k % 3]))
    const mk = (first: number) => [...filler, { time: 10, strength: first, pitchHz: 500, pitchConfidence: 0.8 }, note(10, 300, 0.8, 40), note(10, 400, 0.8, 60)]
    const withNaN = plan({ onsets: mk(NaN) })
    const with50 = plan({ onsets: mk(50) })
    return JSON.stringify(withNaN.effects) === JSON.stringify(with50.effects) && JSON.stringify(withNaN.notes) === JSON.stringify(with50.notes) && withNaN.notes.filter(n => near(n.time, 10)).length === 3
  })())

  const BANDS3 = [{ bassStrength: 80, midStrength: 20, highStrength: 5 }, { bassStrength: 10, midStrength: 80, highStrength: 20 }, { bassStrength: 5, midStrength: 20, highStrength: 90 }]
  const sevenOfTen = [392, 440, 494, 523, 587, 659, 698, 440, 440, 440].map((hz, k) => note(1 + k * 1.2, hz, k < 7 ? 0.8 : 0.1, 70, BANDS3[k % 3]))
  const tooFew = plan({ onsets: sevenOfTen })
  const tooFewRow = tooFew.report.sections[0]
  check('fix/reason: 10 onsets with 7 confident and well spread pitches fall back with the reason "too_few_confident" (not "flat_pitch")', tooFewRow.fallback && tooFewRow.mode === 'tilt' && tooFewRow.fallbackReason === 'too_few_confident' && tooFewRow.confident === 7, JSON.stringify(tooFewRow))
  check('fix/reason: the warning says how many confident pitches there were and that more are needed, not that the pitch is flat', tooFew.report.warnings.some(w => /only 7 confident pitches/.test(w) && /at least 8 needed/.test(w)) && !tooFew.report.warnings.some(w => /flat/.test(w)), JSON.stringify(tooFew.report.warnings))
  check('fix/reason: the same 10 onsets without band strengths are skipped, and the reason names the 7 confident pitches', (() => {
    const bare = plan({ onsets: sevenOfTen.map(o => ({ time: o.time, strength: o.strength, pitchHz: o.pitchHz, pitchConfidence: o.pitchConfidence })) })
    const row = bare.report.sections[0]
    return row.status === 'skipped' && /only 7 confident pitches/.test(row.reason) && !/flat/.test(row.reason) && row.fallbackReason === ''
  })())
  check('fix/reason: the flat-pitch and low-confidence reasons are unchanged', (() => {
    const flat = plan({ onsets: Array.from({ length: 12 }, (_, k) => note(1 + k * 0.8, 440 * (1 + (k % 2) * 0.002), 0.9, 70, BANDS3[k % 3])) })
    const low = plan({ onsets: Array.from({ length: 12 }, (_, k) => note(1 + k * 0.8, [392, 440, 523][k % 3], k < 3 ? 0.9 : 0.1, 70, BANDS3[k % 3])) })
    return flat.report.sections[0].fallbackReason === 'flat_pitch' && low.report.sections[0].fallbackReason === 'low_confidence'
  })())

  // ---- I5: the headline rho is for the pitched sections only; tilt sections are counted apart ----
  {
    // section A (0-20): 16 notes on rising pitches; section B (20-40): 16 confident but FLAT pitches whose tiny differences run AGAINST the band tilt that places them
    const aNotes = Array.from({ length: 16 }, (_, k) => note(1 + k * 1.1, [392, 440, 523][k % 3], 0.9, 70, BANDS3[k % 3]))
    const bNotes = Array.from({ length: 16 }, (_, k) => note(21 + k * 1.1, [441, 440, 439][k % 3], 0.9, 70, BANDS3[k % 3]))
    const two = plan({ sections: [section(0, 20, 'groove', 0, 'A'), section(20, 40, 'groove', 1, 'B')], onsets: [...aNotes, ...bNotes] })
    const modes = two.report.sections.map(s => s.mode)
    const sectionsWith = (mode: boolean) => two.report.sections.map(s => ({ startTime: s.startTime, endTime: s.endTime, label: s.label, ...(mode ? { mode: s.mode === 'tilt' ? ('tilt' as const) : ('pitch' as const) } : {}) }))
    const all = [...aNotes, ...bNotes]
    const mixed = scorePianoKeys({ onsets: all, effects: two.effects, stageLightIds: STAGE_IDS, sections: sectionsWith(true) })
    const plainScore = scorePianoKeys({ onsets: all, effects: two.effects, stageLightIds: STAGE_IDS, sections: sectionsWith(false) })
    const aOnly = scorePianoKeys({ onsets: aNotes, effects: two.effects.filter(e => e.startTime < 20), stageLightIds: STAGE_IDS, sections: [{ startTime: 0, endTime: 20 }] })
    check('fix/rho: the fixture really has one pitch section and one band-tilt section', JSON.stringify(modes) === '["pitch","tilt"]', JSON.stringify(modes))
    check('fix/rho: without section modes rhoPitched, rhoHeadline and rho are the same number and no section is counted as pitched or tilt', plainScore.rho !== null && plainScore.rhoPitched === plainScore.rho && plainScore.rhoHeadline === plainScore.rho && plainScore.pitchedSections === 0 && plainScore.tiltSections === 0)
    check('fix/rho: with modes the headline is the pitched sections only, equal to scoring section A alone', mixed.rhoPitched !== null && aOnly.rho !== null && near(mixed.rhoPitched, aOnly.rho, 1e-9) && mixed.rhoHeadline === mixed.rhoPitched && mixed.pitchedSections === 1 && mixed.tiltSections === 1, JSON.stringify({ pitched: mixed.rhoPitched, a: aOnly.rho, whole: mixed.rho }))
    check('fix/rho: the whole-show rho stays reported and is the lower number (the tilt section runs against the pitch)', mixed.rho !== null && mixed.rhoPitched !== null && mixed.rho < mixed.rhoPitched - 0.05 && mixed.rhoPitchedNotes < mixed.rhoNotes, JSON.stringify({ whole: mixed.rho, pitched: mixed.rhoPitched, notes: [mixed.rhoPitchedNotes, mixed.rhoNotes] }))
    check('fix/rho: the target is judged on the headline: the pitched sections reach 0.70 while the whole show is lower', mixed.rhoHeadline !== null && mixed.rhoHeadline >= PIANO_KEYS_RHO_TARGET && mixed.rho !== null && mixed.rho < mixed.rhoHeadline, JSON.stringify({ headline: mixed.rhoHeadline, whole: mixed.rho }))
    check('fix/rho: every section tilt gives a null headline (nothing to compare), not a number', (() => {
      const m = scorePianoKeys({ onsets: bNotes, effects: two.effects.filter(e => e.startTime >= 20), stageLightIds: STAGE_IDS, sections: [{ startTime: 20, endTime: 40, mode: 'tilt' }] })
      return m.rhoHeadline === null && m.rhoPitched === null && m.pitchedSections === 0 && m.tiltSections === 1 && !m.pass
    })())
  }
}

// =========================================================================================================
// 10. Slice 1b: the concept inside the planner, the settings, the exporter (the REAL path, no stand-ins)
// =========================================================================================================
{
  // ---- a Carol-like song: 3/4 four-note ostinato (G4 A4 Bb4 A4), three energy plateaus, one noise section ----
  const DURATION = 133
  const BEAT = 60 / BPM
  const STEP = 0.05
  const round3 = (v: number) => Math.round(v * 1000) / 1000
  const timeline: TimelinePoint[] = []
  for (let i = 0; i * STEP <= DURATION; i++) {
    const time = round3(i * STEP)
    const sinceBeat = time % BEAT
    const envelope = Math.exp(-sinceBeat / (BEAT * 0.35))
    const level = time < 30 ? 15 + (time / 30) * 55 : time < 70 ? 70 : time < 100 ? 95 : time < 115 ? 60 : 35
    timeline.push({
      time, beat: sinceBeat < STEP,
      bass: Math.min(100, level * 0.5 + 20 * envelope), mid: Math.min(100, level * 0.8 + 8 * envelope),
      high: Math.min(100, level * 0.4 + 5 * envelope), volume: Math.min(100, level + 4 * envelope),
    })
  }
  const songSections = labelSections(timeline, splitSectionsByPhrase(deriveSections(timeline, DURATION), timeline, BPM, DURATION))
  const NOISE_INDEX = 0
  const PITCHES = [392, 440, 466, 440]
  const songOnsets = (() => {
    const out: Array<{ time: number; strength: number; pitchHz: number; pitchConfidence?: number }> = []
    const rand = mulberry32(2026)
    const bar = 3 * BEAT
    songSections.forEach((sec, index) => {
      if (index === NOISE_INDEX) {
        for (let t = sec.startTime + rand() * 0.9; t < sec.endTime; t += 0.12 + rand() * 1.4) out.push({ time: round3(t), strength: Math.round(20 + rand() * 60), pitchHz: 0, pitchConfidence: 0.1 })
        return
      }
      for (let b = 0; b * bar + 0.37 < sec.endTime; b++) {
        ;[0, 1, 1.5, 2].forEach((beat, k) => {
          const t = 0.37 + b * bar + beat * BEAT
          if (t < sec.startTime || t >= sec.endTime) return
          out.push({ time: round3(t + (rand() * 2 - 1) * 0.01), strength: Math.round(60 * (0.9 + 0.2 * rand())), pitchHz: PITCHES[k] * (1 + (rand() - 0.5) * 0.01), pitchConfidence: 0.8 })
        })
      }
    })
    return out.sort((a, b) => a.time - b.time)
  })()

  // ---- the rig: strips are NOT listed in placement order; a not-in-show strip, a white strip, LIFX, cloud lamps and plugs ----
  const SCENES = ['Twinkle', 'Candlelight', 'Snowflake', 'Energetic', 'Breathe', 'Crossing', 'Christmas']
  const rig: Light[] = []
  const addRig = (name: string, type: LightType, x: number, extra: Partial<Light> = {}) => {
    const k = rig.length + 1
    rig.push({ id: `rig-${k}`, name, type, position: { x: 40 + k * 30, y: 80 }, position3d: { x, y: 2, z: 0 }, entityId: `${type === LightType.GeenioSocket ? 'switch' : 'light'}.rig_${k}`, ...extra })
  }
  const strip = (i: number) => ({ hasSegments: true, segmentCount: 10, supportedEffects: SCENES, musicModeEntityId: `select.rig_${i}_music_mode`, supportedMusicModes: ['Energic', 'Rhythm'] })
  addRig('Underglow H6176 3', LightType.GoveeStrip, 7, strip(1))
  addRig('Roof H6176 2', LightType.GoveeStrip, 1, strip(2))
  addRig('Driveway H6175', LightType.GoveeStrip, 4, strip(3))
  addRig('Hidden strip', LightType.GoveeStrip, 10, { ...strip(4), inShow: false })
  addRig('White strip', LightType.GoveeStripWhite, 5)
  addRig('Green Lamp', LightType.LifxBulb, 9, { supportedEffects: ['colorloop', 'pulse', 'morph', 'flame'] })
  addRig('Downstairs', LightType.GoveeBulb, 10, { supportedEffects: SCENES })
  addRig('Deer Lamp', LightType.GoveeBulb, 10, { supportedEffects: SCENES })
  addRig('Plug 1', LightType.GeenioSocket, 11)
  addRig('Plug 2', LightType.GeenioSocket, 11)
  const byName = (name: string) => rig.find(l => l.name === name)!.id
  const STAGE = [byName('Roof H6176 2'), byName('Driveway H6175'), byName('Underglow H6176 3')] // placement order, low to high
  const NOT_STAGE = rig.filter(l => !STAGE.includes(l.id)).map(l => l.id)
  const advent = COLOR_THEMES.find(t => t.name === 'Advent')!
  const pulseAll = { ...DEFAULT_PULSE_LOCK_SETTINGS, enabled: true, scope: 'all' as const }

  let planId = 0
  const planWith = (visualConcept: 'off' | 'piano_keys' | undefined, extra: Partial<PlanShowInput> = {}) => {
    planId = 0
    return planShowDetailed({
      lights: rig, timeline, sections: songSections, bpm: BPM, duration: DURATION, theme: advent, density: 'sparse', premade: true,
      variation: 1, allowDeviceEffects: false, pulseLock: pulseAll, onsets: songOnsets, ...(visualConcept === undefined ? {} : { visualConcept }), newId: () => `plan_${++planId}`, ...extra,
    })
  }
  const off = planWith(undefined)
  const offExplicit = planWith('off')
  const on = planWith('piano_keys')
  const report = on.concept!
  const conceptCues = on.effects.filter(e => tagged(e))
  const conceptFlashes = conceptCues.filter(e => e.parameters.pulseFlash)
  const CEILING = pulseCallCeiling(DURATION, 'sparse', false)
  const CFG: ExportConfig = { mqttTopic: 'fixture/topic', scriptName: 'Concept Fixture', transitionSpeed: 0.3 }
  const exportYaml = (effects: Effect[], groupCalls: boolean) => new YamlGenerator().generateScriptOnly(rig, effects, { ...CFG, groupCalls }, DURATION)
  const groupedYaml = exportYaml(on.effects, true)
  const groupedCalls = countServiceCalls(groupedYaml)
  // ---- 10a. off: nothing changes (the 60+ frozen plan hashes elsewhere stay byte-identical) ----
  check('integration/off: no visualConcept argument and "off" plan byte-identically, with no report', JSON.stringify(off.effects) === JSON.stringify(offExplicit.effects) && off.concept === null && offExplicit.concept === null)
  check('integration/off: no cue carries the concept tag', off.effects.every(e => !tagged(e)) && computeTimelineHash(off.effects) === computeTimelineHash(offExplicit.effects))
  check('integration/off: the concept changes the show (a different timeline hash) when on', computeTimelineHash(on.effects) !== computeTimelineHash(off.effects))

  // ---- 10b. on: strips only ----
  check('integration/on: the concept ran (ok, status played, report mode piano_keys)', report.ok && report.mode === 'piano_keys' && report.status === 'ok' && report.notes > 100, JSON.stringify({ ok: report.ok, status: report.status, notes: report.notes }))
  check('integration/on: the stage is the 3 in-show fast strips in PLACEMENT order (not list order)', JSON.stringify(report.stage.map(s => s.lightId)) === JSON.stringify(STAGE), JSON.stringify(report.stage.map(s => s.name)))
  check('integration/on: concept cues exist and sit on the 3 stage strips only', conceptCues.length > 0 && predicates.onlyLights(conceptCues, new Set(STAGE)))
  check('integration/on: never a cloud lamp, plug, white strip, LIFX lamp or a light that is not in the show', conceptCues.every(e => !NOT_STAGE.includes(e.lightId)) && report.excluded.length >= 4)
  check('integration/on: lights the concept does not own keep their planner cues byte-identical (plugs, cloud lamps, white strip, hidden strip)', (() => {
    // ids come from one counter shared with the later passes, so compare the cues without their ids
    const own = (effects: Effect[]) => JSON.stringify(effects.filter(e => [byName('Plug 1'), byName('Plug 2'), byName('Downstairs'), byName('Deer Lamp'), byName('White strip'), byName('Hidden strip')].includes(e.lightId)).map(e => JSON.stringify({ ...e, id: '' })).sort())
    return own(off.effects) === own(on.effects)
  })())
  check('integration/on: every concept flash is a plain palette-locked colour cue (pulse flash tag, no scene or device effect)', conceptFlashes.length > 100 && conceptFlashes.every(e => e.type === EffectType.Color && !!e.parameters.color && !e.parameters.nativeEffectName && !e.parameters.goveeMusicMode && !e.parameters.lifxEffect && !!e.parameters.pulseFlash))
  check('integration/on: the report counts match the show (notes = flashes, cues = tagged cues)', report.notes === conceptFlashes.length && report.cues === conceptCues.length, `${report.notes}/${conceptFlashes.length} ${report.cues}/${conceptCues.length}`)
  check('integration/on: no tagged cue overlaps another cue on its strip (the concept owns the light there)', STAGE.every(id => {
    const mine = on.effects.filter(e => e.lightId === id).sort((a, b) => a.startTime - b.startTime || a.endTime - b.endTime)
    return mine.every((e, i) => i === 0 || mine[i - 1].endTime <= e.startTime + EPS || !(tagged(mine[i - 1]) || tagged(e)))
  }))
  check('integration/on: the noise section (no pitch, no band data) plays no keys and is reported, not faked', report.sections.some(s => s.status === 'skipped') && conceptCues.every(e => e.startTime >= songSections[NOISE_INDEX].endTime - 1e-6 || e.endTime <= songSections[NOISE_INDEX].startTime + 1e-6))
  check('integration/on: pitch order reads through the real planner (rho >= 0.70, all 3 strips used)', (() => {
    const m = scorePianoKeys({ onsets: songOnsets, effects: conceptCues, stageLightIds: STAGE })
    return m.rho !== null && m.rho >= PIANO_KEYS_RHO_TARGET && m.coverage.mean === 1
  })())

  // ---- 10c. Pulse Lock does not double-drive ----
  const inRanges = (t: number, secs: ReadonlyArray<{ status: string; startTime: number; endTime: number }>) => secs.some(s => s.status === 'played' && t >= s.startTime - 1e-6 && t < s.endTime - 1e-6)
  const playedSpans = report.sections.filter(s => s.status === 'played')
  const inPlayed = (e: Effect) => playedSpans.some(s => e.startTime >= s.startTime - 1e-6 && e.startTime < s.endTime - 1e-6)
  check('integration/pulse: the fixture really plays several concept sections', playedSpans.length >= 3)
  check('integration/pulse: Pulse Lock puts no cue of its own on a stage strip inside a concept section', on.effects.filter(e => STAGE.includes(e.lightId) && inPlayed(e) && !tagged(e) && (e.parameters.pulseFlash || (e.parameters as { pulseLock?: boolean }).pulseLock)).length === 0)
  check('integration/pulse: with the concept off the same fixture has Pulse Lock cues on those strips (so the skip is the concept, not luck)', off.effects.filter(e => STAGE.includes(e.lightId) && (e.parameters as { pulseLock?: boolean }).pulseLock).length > 0)
  check('integration/pulse: Pulse Lock still drives the slow lamp (LIFX) next to the concept', on.effects.some(e => e.lightId === byName('Green Lamp') && (e.parameters as { pulseLock?: boolean }).pulseLock))
  check('integration/pulse: with only the strips in the rig, Pulse Lock says the concept already plays them (no lane, no double drive)', (() => {
    const stripsOnly = rig.filter(l => STAGE.includes(l.id))
    planId = 0
    const p = planShowDetailed({
      lights: stripsOnly, timeline, sections: songSections, bpm: BPM, duration: DURATION, theme: advent, density: 'sparse', premade: true,
      variation: 1, allowDeviceEffects: false, pulseLock: pulseAll, onsets: songOnsets, visualConcept: 'piano_keys', newId: () => `plan_${++planId}`,
    })
    const text = JSON.stringify(p.pulse?.sections ?? [])
    const stripFlashes = p.effects.filter(e => e.parameters.pulseFlash && !e.parameters.visualConcept && inRanges(e.startTime, p.concept?.sections ?? []))
    return /A visual concept plays .* here, so Pulse Lock leaves/.test(text) && stripFlashes.length === 0
  })())
  check('integration/pulse: no two cues of one strip overlap anywhere in the final show', STAGE.every(id => predicates.noOverlap(on.effects.filter(e => e.lightId === id && e.endTime > e.startTime))))

  // ---- 10d. ceilings (shared with Pulse Lock) on the real grouped export ----
  check('integration/ceiling: the exported grouped script stays under the Pulse Lock ceiling with the concept AND Pulse Lock', groupedCalls <= CEILING && groupedCalls > countServiceCalls(exportYaml(off.effects, true)), `${groupedCalls} vs ${CEILING}`)
  check('integration/ceiling: the pass keeps a tenth of the ceiling for Pulse Lock when it is on', report.pulseReserve === Math.round(CEILING * VISUAL_CONCEPT_PULSE_RESERVE) && report.callsGrouped <= CEILING - report.pulseReserve && report.ceiling === CEILING)
  check('integration/ceiling: the report grouped count equals the estimator on the same effects (pass sized against the real script)', (() => {
    const noPulse = planWith('piano_keys', { pulseLock: undefined })
    return noPulse.concept !== null && estimateServiceCalls(noPulse.effects, rig, DURATION, undefined, undefined, true) === noPulse.concept.callsGrouped
  })())
  {
    // a base show with a known room: filler cues on the white strip (a local light, one call each), nothing else; the concept must fit the room
    const lamp = byName('White strip')
    const filler = (n: number): Effect[] => Array.from({ length: n }, (_, i) => ({
      id: `fill_${i}`, lightId: lamp, type: EffectType.Color, startTime: 1 + i * 0.06, endTime: 1.05 + i * 0.06, parameters: { color: i % 2 ? RED : GREEN, brightness: 80 },
    }))
    const run = (fill: number, extra: { mode?: 'off' | 'piano_keys'; pulse?: boolean } = {}) => {
      let k = 0
      return applyVisualConcepts({
        mode: extra.mode ?? 'piano_keys', effects: filler(fill), lights: rig, allLights: rig, sections: songSections, timeline, onsets: songOnsets, bpm: BPM, duration: DURATION,
        density: 'sparse', pulseLockEnabled: extra.pulse === true, palette: advent.colors, newId: () => `vc_${++k}`,
      })
    }
    const callsOf = (e: Effect[]) => estimateServiceCalls(e, rig, DURATION, undefined, undefined, true)
    // how many filler cues make the base show use all but `room` calls of the ceiling (measured with the real estimator)
    const fillFor = (room: number) => { let n = 20; while (callsOf(filler(n)) < CEILING - room && n < 2000) n += 5; return n }
    const room = 60
    const nTight = fillFor(room)
    const tight = run(nTight)
    check('integration/ceiling: the filler base uses all but ~60 calls of the ceiling (the test is really tight)', callsOf(filler(nTight)) >= CEILING - room && callsOf(filler(nTight)) < CEILING, `${callsOf(filler(nTight))} of ${CEILING} (n=${nTight})`)
    check('integration/ceiling: a tight base leaves the concept little room; it drops the rest by the budget and the exported script still fits', tight.report !== null && tight.report.ok && tight.report.droppedBy.budget > 0 && tight.report.callsGrouped <= CEILING && callsOf(tight.effects) <= CEILING && callsOf(tight.effects) > callsOf(filler(nTight)), JSON.stringify({ dropped: tight.report?.droppedBy, calls: tight.report?.callsGrouped, now: callsOf(tight.effects) }))
    const nShared = fillFor(200)
    const shared = run(nShared, { pulse: true })
    check('integration/ceiling: with Pulse Lock on, the concept stays a tenth of the ceiling below it (the room Pulse Lock keeps)', shared.report !== null && shared.report.ok && shared.report.pulseReserve === Math.round(CEILING * VISUAL_CONCEPT_PULSE_RESERVE) && shared.report.droppedBy.budget > 0 && shared.report.callsGrouped <= CEILING - shared.report.pulseReserve && callsOf(shared.effects) <= CEILING - shared.report.pulseReserve, JSON.stringify({ reserve: shared.report?.pulseReserve, calls: shared.report?.callsGrouped, dropped: shared.report?.droppedBy }))
    const roomy = run(10)
    check('integration/ceiling: with room to spare the same pass drops nothing by the budget', roomy.report !== null && roomy.report.droppedBy.budget === 0 && roomy.report.notes > 100)
    const nFull = fillFor(-30)
    const full = run(nFull)
    check('integration/ceiling: a base show already over the ceiling is left exactly as planned, with a reason', callsOf(filler(nFull)) > CEILING && full.report !== null && !full.report.ok && full.report.reason.length > 0 && full.effects.length === nFull && full.effects.every(e => !tagged(e)), `${callsOf(filler(nFull))} vs ${CEILING}`)
    check('integration/ceiling: mode off returns the very same effects and no report', (() => { const e = filler(3); const o = applyVisualConcepts({ mode: 'off', effects: e, lights: rig, sections: songSections, timeline, bpm: BPM, duration: DURATION, density: 'sparse', palette: advent.colors, newId: () => 'x' }); return o.effects === e && o.report === null })())
  }

  // ---- 10e. settings: round trip through the show file, the snapshot, the summary ----
  const rawShow = (extra: Record<string, unknown> = {}) => ({
    id: 'concept_show', name: 'Concept show', updatedAt: '2026-12-04T00:00:00.000Z', duration: 10, bpm: 120,
    analysisResult: { duration: 10, bpm: 120, timeline: [], sections: [] }, lights: [], effects: [], globalEffects: [], ...extra,
  })
  const load = (extra: Record<string, unknown>) => normalizeShow(JSON.parse(JSON.stringify(rawShow(extra))))
  check('integration/settings: piano_keys survives the show file', load({ visualConcept: 'piano_keys' }).visualConcept === 'piano_keys')
  check('integration/settings: off, junk and a legacy file store no key at all (byte-identical to before)', ['off', 'bogus', 5, null, true, {}].every(v => !('visualConcept' in load({ visualConcept: v }))) && !('visualConcept' in load({})) && JSON.stringify(load({})) === JSON.stringify(normalizeShow(JSON.parse(JSON.stringify(rawShow())))))
  check('integration/settings: sanitizeVisualConcept accepts only the two known modes', sanitizeVisualConcept('piano_keys') === 'piano_keys' && sanitizeVisualConcept('off') === 'off' && sanitizeVisualConcept('Piano keys') === 'off' && sanitizeVisualConcept(undefined) === 'off')
  check('integration/settings: a concept cue keeps its tag through the saved file; a non-true tag is dropped', (() => {
    const cue = (extra: Record<string, unknown>) => ({ id: 'e1', lightId: 'l1', type: 'color', startTime: 1, endTime: 2, parameters: { color: { r: 1, g: 2, b: 3 }, brightness: 50, ...extra } })
    const kept = load({ effects: [cue({ visualConcept: true, pulseFlash: true })] }).effects[0]?.parameters as { visualConcept?: boolean } | undefined
    const dropped = load({ effects: [cue({ visualConcept: 'yes' })] }).effects[0]?.parameters as { visualConcept?: boolean } | undefined
    return kept?.visualConcept === true && dropped !== undefined && !('visualConcept' in dropped)
  })())
  check('integration/settings: pitchConfidence survives the saved file (clamped to 0..1), so a reloaded show still scores', (() => {
    const onsets = [{ time: 1, strength: 50, pitchHz: 440, pitchConfidence: 0.8 }, { time: 2, strength: 50, pitchHz: 440, pitchConfidence: 7 }, { time: 3, strength: 50, pitchHz: 440 }]
    const back = load({ analysisResult: { duration: 10, bpm: 120, timeline: [], sections: [], onsets } }).analysisResult?.onsets
    return !!back && back[0].pitchConfidence === 0.8 && back[1].pitchConfidence === 1 && back[2].pitchConfidence === undefined
  })())
  const settingsOf = (visualConcept?: 'off' | 'piano_keys') => planSettingsFor({
    songKey: 'k', themeName: 'Advent', density: 'sparse', premade: true, variation: 1, allowDeviceEffects: false, pulseLock: DEFAULT_PULSE_LOCK_SETTINGS,
    ...(visualConcept === undefined ? {} : { visualConcept }), sceneAllowlist: [], lights: rig,
  })
  check('integration/stale: the snapshot has no visualConcept key when none (frozen snapshots stay identical)', !('visualConcept' in settingsOf()) && !('visualConcept' in settingsOf('off')) && !('visualConcept' in normalizePlanSettings({ showKey: 'k', themeName: 'Advent' })))
  check('integration/stale: choosing Piano keys after generating marks Step 3 stale and names it', (() => {
    const diff = diffPlanSettings(settingsOf('off'), settingsOf('piano_keys'))
    return diff.includes('visual concept') && !arePlanSettingsEqual(settingsOf('off'), settingsOf('piano_keys')) && diffPlanSettings(settingsOf('piano_keys'), settingsOf('off')).includes('visual concept')
  })())
  check('integration/stale: the same concept is not stale; off equals undefined', arePlanSettingsEqual(settingsOf('piano_keys'), settingsOf('piano_keys')) && arePlanSettingsEqual(settingsOf('off'), settingsOf()) && diffPlanSettings(settingsOf('piano_keys'), settingsOf('piano_keys')).length === 0)
  check('integration/stale: a snapshot round-trips the concept and a bogus stored value is dropped', normalizePlanSettings({ showKey: 'k', themeName: 'Advent', visualConcept: 'piano_keys' }).visualConcept === 'piano_keys' && !('visualConcept' in normalizePlanSettings({ showKey: 'k', themeName: 'Advent', visualConcept: 'bogus' as never })))
  check('integration/summary: the generated-show line names the concept only when on', (() => {
    const snap = (s: ReturnType<typeof settingsOf>) => ({ settings: s, effectCount: 10, callCount: 20, pulsesKept: 3, timelineHash: 'abcdef0123456789' }) as Parameters<typeof formatGeneratedShowSummary>[0]
    return /Visual concept: Piano keys/.test(formatGeneratedShowSummary(snap(settingsOf('piano_keys')))) && !/Visual concept/.test(formatGeneratedShowSummary(snap(settingsOf('off'))))
  })())
  const lines = summarizeVisualConcept(report)
  check('integration/summary: the headline gives notes, strips, fallbacks, budget drops and calls', lines.length > 0 && lines[0].startsWith(`Visual concept: Piano keys, ${report.notes} notes on ${report.strips} strips; `) && /fell back to band tilt|no section fell back/.test(lines[0]) && lines[0].includes(`dropped ${report.droppedBy.budget} by the call budget`) && lines[0].includes(`ceiling ${report.ceiling}`), lines[0])
  check('integration/summary: a section that did not play is named with its reason', lines.some(l => /skipped|no keys|need/i.test(l) && /^[A-Za-z]/.test(l) && !l.startsWith('Visual concept')))
  check('integration/summary: no report gives no lines', summarizeVisualConcept(null).length === 0 && summarizeVisualConcept(undefined).length === 0)

  // ---- 10f. a rig the concept cannot use: the show is left exactly as planned, the reason is plain, the UI disables the choice ----
  {
    const lonely = rig.filter(l => l.id !== byName('Driveway H6175') && l.id !== byName('Underglow H6176 3'))
    planId = 0
    const p = planShowDetailed({
      lights: lonely, timeline, sections: songSections, bpm: BPM, duration: DURATION, theme: advent, density: 'sparse', premade: true,
      variation: 1, allowDeviceEffects: false, pulseLock: pulseAll, onsets: songOnsets, visualConcept: 'piano_keys', newId: () => `plan_${++planId}`,
    })
    planId = 0
    const plain = planShowDetailed({
      lights: lonely, timeline, sections: songSections, bpm: BPM, duration: DURATION, theme: advent, density: 'sparse', premade: true,
      variation: 1, allowDeviceEffects: false, pulseLock: pulseAll, onsets: songOnsets, newId: () => `plan_${++planId}`,
    })
    check('integration/rig: one fast strip gives no concept cues, a reason, and the same show as without it', p.concept !== null && !p.concept.ok && /at least 2 fast/.test(p.concept.reason) && p.effects.every(e => !tagged(e)) && JSON.stringify(p.effects) === JSON.stringify(plain.effects), JSON.stringify({ concept: p.concept && { ok: p.concept.ok, reason: p.concept.reason }, tagged: p.effects.filter(e => tagged(e)).length, n1: p.effects.length, n2: plain.effects.length }))
    check('integration/rig: the summary says so ("did nothing")', /did nothing: .*at least 2 fast/.test(summarizeVisualConcept(p.concept)[0] ?? ''))
    const status1 = pianoKeysRigStatus(lonely)
    const status3 = pianoKeysRigStatus(rig)
    check('integration/rig: the UI status is not ok with a reason for 1 strip, ok for the real rig, and lists the order', !status1.ok && status1.reason.length > 0 && status3.ok && status3.reason === '' && JSON.stringify(status3.stage) === JSON.stringify(['Roof H6176 2', 'Driveway H6175', 'Underglow H6176 3']), JSON.stringify(status3.stage))
    check('integration/rig: cloud-only, plugs-only and not-in-show-only rigs are not ok', !pianoKeysRigStatus(rig.filter(l => /Downstairs|Deer|Plug|Hidden/.test(l.name))).ok)
  }

  // ---- 10g. the exporter emits the cues like pulse flashes ----
  {
    type Call = { t: number; service: string; entities: string[]; data: string }
    const PHASE = 1_000_000
    const readCalls = (yaml: string): Call[] => {
      const calls: Call[] = []
      let t = 0
      let phase = 0
      let current: Call | null = null
      let inList = false
      let inData = false
      for (const line of yaml.split('\n')) {
        if (/# Turn off all lights at start/.test(line)) phase = -PHASE
        else if (/# Turn off all lights at end/.test(line)) phase = PHASE
        else if (phase < 0 && line === '') phase = 0
        const delay = /\(([\d.]+) - \(as_timestamp/.exec(line)
        if (delay) { t = Number(delay[1]); continue }
        const service = /^ {2}- service: (.+)$/.exec(line)
        if (service) { current = { t: t + phase, service: service[1], entities: [], data: '' }; calls.push(current); inList = false; inData = false; continue }
        if (!current) continue
        if (/^ {6}entity_id:$/.test(line)) { inList = true; continue }
        const single = /^ {6}entity_id: (.+)$/.exec(line)
        if (single && !inData) { current.entities.push(single[1]); continue }
        const item = /^ {8}- (.+)$/.exec(line)
        if (item && inList) { current.entities.push(item[1]); continue }
        if (/^ {4}data:$/.test(line)) { inList = false; inData = true; continue }
        if (inData && /^ {6}\S/.test(line)) current.data += `${line.trim()};`
      }
      return calls
    }
    const perEntity = (calls: Call[]) => {
      const map = new Map<string, string[]>()
      for (const call of calls) for (const entity of call.entities) map.set(entity, [...(map.get(entity) ?? []), `${call.t}|${call.service}|${call.data}`])
      return map
    }
    const sameSet = (a: Call[], b: Call[]) => {
      const x = perEntity(a)
      const y = perEntity(b)
      if (x.size !== y.size) return false
      for (const [entity, list] of x) if (JSON.stringify([...list].sort()) !== JSON.stringify([...(y.get(entity) ?? [])].sort())) return false
      return true
    }
    const entityOf = (id: string) => rig.find(l => l.id === id)!.entityId!
    const stageEntities = STAGE.map(entityOf)
    const grouped = readCalls(groupedYaml)
    const ungrouped = readCalls(exportYaml(on.effects, false))
    const showCalls = grouped.filter(c => c.t >= 0 && c.t < PHASE)
    // every concept flash start must be a call on that strip's entity (a cue the exporter dropped would be missing)
    const callTimes = (entity: string) => showCalls.filter(c => c.entities.includes(entity)).map(c => c.t)
    const missing = conceptFlashes.filter(e => !callTimes(entityOf(e.lightId)).some(t => Math.abs(t - e.startTime) < 0.011))
    check('integration/export: every concept flash is a call on its own strip in the grouped script (none dropped as insignificant)', conceptFlashes.length > 100 && missing.length === 0, `${missing.length} of ${conceptFlashes.length} missing`)
    check('integration/export: the grouped script expands to exactly the ungrouped calls', sameSet(grouped, ungrouped) && grouped.length < ungrouped.length)
    check('integration/export: grouped calls only merge one integration (a stage strip only shares a call with other Govee LAN strips, never a LIFX lamp, cloud lamp or plug)', grouped.every(c => !c.entities.some(e => stageEntities.includes(e)) || c.entities.every(e => stageEntities.includes(e) || [LightType.GoveeStrip, LightType.GoveeStripWhite].includes(rig.find(l => l.entityId === e)?.type as LightType))), JSON.stringify(grouped.find(c => c.entities.some(e => stageEntities.includes(e)) && !c.entities.every(e => stageEntities.includes(e) || [LightType.GoveeStrip, LightType.GoveeStripWhite].includes(rig.find(l => l.entityId === e)?.type as LightType)))))
    check('integration/export: per-strip calls are in time order', stageEntities.every(entity => { const ts = callTimes(entity); return ts.every((t, i) => i === 0 || t >= ts[i - 1] - 1e-9) }))
    check('integration/export: every stage strip is turned off at the start and again at the end of the show', stageEntities.every(entity => grouped.some(c => c.t < 0 && c.entities.includes(entity) && /turn_off/.test(c.service)) && grouped.some(c => c.t >= PHASE && c.entities.includes(entity) && /turn_off/.test(c.service))))
    check('integration/export: the hidden strip, plugs and cloud lamps get no concept cue and the hidden strip no call at all', !/light\.rig_4\b/.test(groupedYaml))
    // two lanes
    const two = new YamlGenerator().generateTwoLaneScripts(rig, on.effects, { ...CFG, groupCalls: true }, DURATION)
    const fast = readCalls(two.fastScript)
    const slow = readCalls(two.slowScript)
    check('integration/export (two lanes): the strips and all their concept calls are in the fast lane only', two.lanes.fast.includes(STAGE[0]) && STAGE.every(id => two.lanes.fast.includes(id) && !two.lanes.slow.includes(id)) && stageEntities.every(entity => fast.some(c => c.entities.includes(entity) && c.t >= 0 && c.t < PHASE) && !slow.some(c => c.entities.includes(entity))))
    check('integration/export (two lanes): the two lanes together are exactly the single grouped script', sameSet([...fast, ...slow], grouped))
    check('integration/export (two lanes): every concept flash is in the fast lane at its time', conceptFlashes.every(e => fast.some(c => c.entities.includes(entityOf(e.lightId)) && Math.abs(c.t - e.startTime) < 0.011)))
    check('integration/export: the estimator equals the exported grouped count', estimateServiceCalls(on.effects, rig, DURATION, undefined, undefined, true) === groupedCalls)
    check('integration/export: the YAML is well formed (a top-level sequence, no tabs, no "undefined" or "NaN")', /^sequence:/m.test(groupedYaml) && !/\t/.test(groupedYaml) && !/undefined|NaN/.test(groupedYaml))
  }

  // ---- 10g2. more rules of the pass, each proven on its own ----
  {
    // restIdleStrips: a strip with no note in a played section holds the section colour at the rest level, and the span is claimed
    // two distinct pitches over three strips: the low and the high strip play, the middle one has no note
    const twoNotes = Array.from({ length: 12 }, (_, k) => note(1 + k * 0.5, k % 2 ? 466 : 392))
    const withRest = plan({ onsets: twoNotes, restIdleStrips: true })
    const without = plan({ onsets: twoNotes })
    const noted = new Set(flashesOf(withRest).map(e => e.lightId))
    const idle = STAGE_IDS.filter(id => !noted.has(id))
    check('integration/rest: with restIdleStrips every strip with no note in a played section holds a steady rest cue, tagged and claimed', noted.size === 2 && idle.length === 1 && idle.every(id => {
      const mine = withRest.effects.filter(e => e.lightId === id)
      return mine.length === 1 && tagged(mine[0]) && !mine[0].parameters.pulseFlash && mine[0].startTime === 0 && mine[0].endTime === 30 && mine[0].parameters.brightness === PULSE_REST_BRIGHTNESS.groove && withRest.claimed.some(c => c.lightId === id && c.startTime === 0 && c.endTime === 30)
    }), JSON.stringify({ noted: [...noted], idle, sections: withRest.report.sections.map(s => [s.status, s.mode, s.reason]), effects: withRest.effects.length, status: withRest.status }))
    check('integration/rest: without it the idle strips are left alone (no cue, no claim): the Slice 1a behaviour', without.effects.every(e => noted.has(e.lightId)) && without.claimed.every(c => noted.has(c.lightId)))
    check('integration/rest: a strip that has notes gets no extra section-long rest cue (no overlap)', predicates.noOverlap(withRest.effects))
    check('integration/rest: a section that is not played gives its strips no rest cue', plan({ onsets: [], restIdleStrips: true }).effects.length === 0)
  }
  {
    // spliceVisualConcept: plain colour cues are trimmed around the claimed span, scene cues touching it are dropped, other lights untouched
    const col = (id: string, lightId: string, start: number, end: number, extra: Partial<Effect['parameters']> = {}): Effect => ({ id, lightId, type: EffectType.Color, startTime: start, endTime: end, parameters: { color: RED, brightness: 80, ...extra } })
    const baseCues: Effect[] = [col('A', 'a', 0, 25), col('B', 'a', 8, 14, { nativeEffectName: 'Twinkle' }), col('C', 'b', 0, 30), col('D', 'a', 25, 30, { nativeEffectName: 'Twinkle' }), col('E', 'a', 10, 20, { visualConcept: true })]
    const mine = col('K', 'a', 10, 20, { visualConcept: true, pulseFlash: true })
    let k = 0
    const out = spliceVisualConcept(baseCues.slice(0, 4), { claimed: [{ lightId: 'a', sectionIndex: 0, startTime: 10, endTime: 20 }], effects: [mine] }, () => `new_${++k}`)
    const onA = out.filter(e => e.lightId === 'a').sort((x, y) => x.startTime - y.startTime)
    check('integration/splice: a plain cue is trimmed to what is left on both sides of the span (the later piece gets a new id)', onA.filter(e => !tagged(e) && !e.parameters.nativeEffectName).map(e => `${e.id}:${e.startTime}-${e.endTime}`).join(',') === 'A:0-10,new_1:20-25')
    check('integration/splice: a scene cue that touches the span is dropped (not trimmed), one outside it is kept', !out.some(e => e.id === 'B') && out.some(e => e.id === 'D'))
    check('integration/splice: another light is untouched (the very same cue) and the concept cue is inserted', out.find(e => e.id === 'C') === baseCues[2] && out.some(e => e.id === 'K') && out.length === 5)
    check('integration/splice: the result is sorted by time, ids are unique and no light overlaps itself', out.every((e, i) => i === 0 || out[i - 1].startTime <= e.startTime) && new Set(out.map(e => e.id)).size === out.length && predicates.noOverlap(out))
    check('integration/splice: the input is not mutated', baseCues[0].endTime === 25 && baseCues.length === 5)
  }
  {
    // Pulse Lock's own report and the grouping decision
    const flashesPL = on.effects.filter(e => e.parameters.pulseFlash && !tagged(e))
    check('integration/pulse: the Pulse Lock report counts its own flashes, not the concept\'s (flashCues and pulsesKept)', on.pulse !== null && on.pulse.flashCues === flashesPL.length && on.pulse.flashCues < on.effects.filter(e => e.parameters.pulseFlash).length, JSON.stringify({ report: on.pulse?.flashCues, own: flashesPL.length }))
    const conceptOnly = planWith('piano_keys', { pulseLock: undefined })
    const noPulse = planWith('off', { pulseLock: undefined })
    check('integration/export: a show whose only tagged cues are concept cues is exported grouped (shouldGroupCalls)', conceptOnly.effects.some(e => tagged(e)) && shouldGroupCalls({ theme: advent, effects: conceptOnly.effects }) && !noPulse.effects.some(e => tagged(e)))
    const offBase = planWith('off', { pulseLock: undefined }) // the choreography before Pulse Lock rewrites it
    const blink = COLOR_THEMES.find(t => t.name === 'Beat Blink')!
    const lone = (extra: Partial<Effect['parameters']>): Effect[] => [{ id: 'g1', lightId: STAGE[0], type: EffectType.Color, startTime: 1, endTime: 2, parameters: { color: RED, brightness: 50, ...extra } }]
    check('integration/export: one concept cue alone switches grouped export on, like a Pulse Lock cue and unlike a plain cue (non-planned theme)', !shouldGroupCalls({ theme: blink, effects: lone({}) }) && shouldGroupCalls({ theme: blink, effects: lone({ visualConcept: true }) }) && shouldGroupCalls({ theme: blink, effects: lone({ pulseLock: true } as never) }))
    const paletteKeys = new Set(advent.colors.map(c => `${c.r},${c.g},${c.b}`))
    check('integration/colour: every concept cue is a palette colour', conceptCues.length > 0 && conceptCues.every(e => !!e.parameters.color && paletteKeys.has(`${e.parameters.color.r},${e.parameters.color.g},${e.parameters.color.b}`)))
    check('integration/colour: the concept uses each section\'s own colour (both palette colours appear, not just the first)', new Set(conceptCues.map(e => `${e.parameters.color!.r},${e.parameters.color!.g},${e.parameters.color!.b}`)).size === 2)
    check('integration/pulse: Pulse Lock\'s kept-pulse count does not include the concept\'s flashes', on.pulse !== null && on.pulse.pulsesKept < new Set(conceptFlashes.map(e => e.startTime)).size, String(on.pulse?.pulsesKept))
    check('integration/colour: where the planner showed a plain colour on a strip at mid-section, the concept plays that colour in that very section', (() => {
      const plainStrip = (e: Effect) => STAGE.includes(e.lightId) && e.type === EffectType.Color && !!e.parameters.color && !e.parameters.nativeEffectName && !e.parameters.goveeMusicMode && !e.parameters.lifxEffect && !e.parameters.effectTheme && !e.parameters.beatBlinkEnabled && !e.parameters.noteChase && !(e.parameters as { pulseLock?: boolean }).pulseLock && !tagged(e)
      const key = (c: { r: number; g: number; b: number }) => `${c.r},${c.g},${c.b}`
      let compared = 0
      const ok = report.sections.filter(s => s.status === 'played').every(s => {
        const mid = (s.startTime + s.endTime) / 2
        const hit = offBase.effects.find(e => plainStrip(e) && e.startTime <= mid && e.endTime > mid)
        if (!hit) return true
        compared++
        const used = conceptCues.filter(e => e.startTime >= s.startTime - 1e-6 && e.startTime < s.endTime - 1e-6)
        return used.length > 0 && used.every(e => key(e.parameters.color!) === key(hit.parameters.color!))
      })
      return ok && compared >= 6
    })())
    check('integration/colour: each concept section uses a colour the planner showed on the strips in that section', report.sections.filter(s => s.status === 'played').every(s => {
      const shown = new Set(offBase.effects.filter(e => STAGE.includes(e.lightId) && e.type === EffectType.Color && e.parameters.color && e.startTime < s.endTime && e.endTime > s.startTime).map(e => `${e.parameters.color!.r},${e.parameters.color!.g},${e.parameters.color!.b}`))
      const used = conceptCues.filter(e => e.startTime >= s.startTime - 1e-6 && e.startTime < s.endTime - 1e-6)
      return used.length > 0 && used.every(e => shown.size === 0 || shown.has(`${e.parameters.color!.r},${e.parameters.color!.g},${e.parameters.color!.b}`))
    }), JSON.stringify(report.sections.filter(s => s.status === 'played').map(s => [s.startTime, s.endTime, [...new Set(offBase.effects.filter(e => STAGE.includes(e.lightId) && e.type === EffectType.Color && e.parameters.color && e.startTime < s.endTime && e.endTime > s.startTime).map(e => `${e.parameters.color!.r},${e.parameters.color!.g},${e.parameters.color!.b}`))], [...new Set(conceptCues.filter(e => e.startTime >= s.startTime - 1e-6 && e.startTime < s.endTime - 1e-6).map(e => `${e.parameters.color!.r},${e.parameters.color!.g},${e.parameters.color!.b}`))]])))
  }
  {
    // the Step 3 / store / UI wiring that cannot run headless (Pinia and Vue): the source must carry it
    const read = (file: string) => fs.readFileSync(path.join(process.cwd(), file), 'utf8')
    const library = read('src/services/showLibraryService.ts')
    const store = read('src/stores/timelineStore.ts')
    const styleControls = read('src/components/ShowStyleControls.vue')
    const syncPanelVue = read('src/components/ShowSyncPanel.vue')
    check('integration/wiring: the saved show carries the concept only when it is not off, and a loaded show restores it after the generation snapshot', /timelineStore\.visualConcept === 'off' \? \{\} : \{ visualConcept: timelineStore\.visualConcept \}/.test(library) && library.indexOf('setLastGenerated(') >= 0 && library.indexOf('timelineStore.setVisualConcept(safe.visualConcept)') > library.indexOf('setLastGenerated('))
    check('integration/wiring: saving a song that is already cached keeps the show\'s concept (sanitized)', /sanitizeVisualConcept\(existing\?\.visualConcept\) === 'piano_keys' \? \{ visualConcept: 'piano_keys' as const \} : \{\}/.test(library))
    check('integration/wiring: the store passes the concept to the planner, keeps its report and clears it with the show', /visualConcept: usedSettings\.visualConcept \?\? 'off'/.test(store) && /this\.conceptReport = planned\.concept/.test(store) && (store.match(/conceptReport = null/g) ?? []).length >= 2)
    check('integration/wiring: Step 3 has the Visual concept select (None / Piano keys), the honest one-liner and the disabled-with-reason state', /data-testid="visual-concept-select"/.test(styleControls) && /VISUAL_CONCEPT_HINT/.test(styleControls) && /:disabled="mode === 'piano_keys' && !rig\.ok"/.test(styleControls) && /data-testid="visual-concept-rig"/.test(styleControls) && /summarizeVisualConcept\(timelineStore\.conceptReport\)/.test(styleControls))
    check('integration/wiring: the sync panel is given the concept the show on screen was generated with', /visualConcept: timelineStore\.lastGenerated\?\.settings\.visualConcept/.test(syncPanelVue))
  }

  // ---- 10h. the sync panel row ----
  {
    const analysis = { duration: DURATION, timeline, onsets: songOnsets as never }
    const model = buildSyncPanel({ cues: on.effects, lights: rig, analysis, sections: songSections, visualConcept: 'piano_keys' })
    const row = model.rows.find(r => r.id === 'concept')
    check('integration/panel: with the concept on, a Piano keys row shows rho, key coverage and notes cued', !!row && /rho 0\.\d\d/.test(row.value) && /coverage/i.test(row.detail) && /cued/i.test(`${row.detail} ${(row.lines ?? []).join(' ')}`), JSON.stringify(row))
    check('integration/panel: the row reports the strips low to high and the confident notes cued', !!row && (row.lines ?? []).some(l => /Roof H6176 2.*Driveway H6175.*Underglow H6176 3/.test(l)) && (row.lines ?? []).some(l => /confident notes cued/.test(l)))
    check('integration/panel: with the concept off there is no concept row and the rows are what they were', !buildSyncPanel({ cues: off.effects, lights: rig, analysis, sections: songSections }).rows.some(r => r.id === 'concept') && !buildSyncPanel({ cues: off.effects, lights: rig, analysis, sections: songSections, visualConcept: 'off' }).rows.some(r => r.id === 'concept'))
    check('integration/panel: the row says plainly that it is scored against pitch estimates, not the real lights', !!row && /pitch estimates/i.test(row.detail))
  }

  // =======================================================================================================================
  // 11b. fix round, through the real planner: reserved windows, default-theme colours, neighbour overhang, the budget loop,
  //      the Pulse Lock guards, pitch-confidence warning, planner order, panel rows
  // =======================================================================================================================
  {
    const norm = (e: Effect) => JSON.stringify({ ...e, id: '' })
    const keyOf = (c: { r: number; g: number; b: number }) => `${c.r},${c.g},${c.b}`
    const overlap = (a: { startTime: number; endTime: number }, b: { startTime: number; endTime: number }) => Math.max(0, Math.min(a.endTime, b.endTime) - Math.max(a.startTime, b.startTime))
    const noPulse = { pulseLock: undefined }
    const sceneTheme = COLOR_THEMES.find(t => t.name === 'Scene Choreography')!
    const tiers = pulseSectionTiers(songSections, timeline)
    const tiered = songSections.map((s, i) => ({ ...s, tier: tiers[i] }))
    const offA = planWith('off', noPulse) // Advent: palette-locked, dark rests and white accents
    const onA = planWith('piano_keys', noPulse)
    const offS = planWith('off', { ...noPulse, theme: sceneTheme }) // the default theme: the strips run scenes
    const onS = planWith('piano_keys', { ...noPulse, theme: sceneTheme })

    // ---- B2 (b): the planner's own dark rests and opening white accents survive ----
    const stageOnOff = offA.effects.filter(e => e.type === EffectType.OnOff && STAGE.includes(e.lightId))
    const accents = offA.effects.filter(e => STAGE.includes(e.lightId) && isOpeningWhiteAccent(e, tiered))
    const onSet = new Set(onA.effects.map(norm))
    check('fix/reserved (Advent, real planner): the show has dark rests and opening white accents on the strips (the checks below are not vacuous)', stageOnOff.length >= 12 && accents.length >= 3, `${stageOnOff.length} rests, ${accents.length} accents`)
    check('fix/reserved (Advent): every dark rest and drop (OnOff false) of a strip is kept verbatim with the concept on', stageOnOff.every(e => onSet.has(norm(e))), `${stageOnOff.filter(e => !onSet.has(norm(e))).length} lost`)
    check('fix/reserved (Advent): every opening white accent of a peak section is kept verbatim', accents.every(e => onSet.has(norm(e))), `${accents.filter(e => !onSet.has(norm(e))).length} lost`)
    check('fix/reserved (Advent): no concept cue touches a dark rest or an accent window of its own strip', onA.effects.filter(tagged).every(c => ![...stageOnOff, ...accents].some(w => w.lightId === c.lightId && c.startTime < w.endTime - EPS && c.endTime > w.startTime + EPS)))
    check('fix/reserved (Advent): notes that fell in those windows are counted as "reserved" in the report and named in the summary line', onA.concept!.droppedBy.reserved > 0 && onA.concept!.sections.some(s => s.droppedBy.reserved > 0) && /left to the planner's rests, accents and scenes/.test(summarizeVisualConcept(onA.concept)[0] ?? ''), JSON.stringify(onA.concept!.droppedBy))
    check('fix/reserved (Advent): the concept still plays a lot (the windows are short) and the sum of drop reasons equals the drops', onA.concept!.notes > 200 && onA.concept!.droppedBy.min_gap + onA.concept!.droppedBy.light_rate + onA.concept!.droppedBy.total_rate + onA.concept!.droppedBy.budget + onA.concept!.droppedBy.reserved === onA.concept!.dropped)
    check('fix/reserved: conceptReservedWindows names exactly the planner\'s OnOff cues, the opening accents and nothing of a plain colour cue', (() => {
      const windows = conceptReservedWindows(offA.effects, new Set(STAGE), tiered)
      return windows.length === stageOnOff.length + accents.length && stageOnOff.every(e => windows.some(w => w.lightId === e.lightId && w.startTime === e.startTime && w.endTime === e.endTime))
    })())

    // ---- B2 (a): the default theme's scenes: one that brushes a section the concept plays is its neighbour's and stays; one inside is replaced ----
    const playedS = onS.concept!.sections.filter(s => s.status === 'played')
    const sceneCues = offS.effects.filter(e => STAGE.includes(e.lightId) && !!e.parameters.nativeEffectName)
    const heaviest = (e: Effect) => Math.max(0, ...playedS.map(s => overlap(e, s)))
    const keepers = sceneCues.filter(e => heaviest(e) <= SECTION_EDGE_SLACK + EPS)
    const replaced = sceneCues.filter(e => heaviest(e) > SECTION_EDGE_SLACK + EPS)
    const onSetS = new Set(onS.effects.map(norm))
    check('fix/neighbour (default theme): the strips run scenes, some belong to sections the concept does not play, most to sections it does', keepers.length >= 1 && replaced.length >= 6, `${keepers.length} outside, ${replaced.length} inside`)
    check('fix/neighbour (default theme): every scene of a section the concept does not play (or that only brushes one) is kept verbatim', keepers.every(e => onSetS.has(norm(e))), `${keepers.filter(e => !onSetS.has(norm(e))).length} lost`)
    check('fix/neighbour (default theme): every scene inside a played section is replaced by the concept (not left under it)', replaced.every(e => !onSetS.has(norm(e))) && predicates.noOverlap(onS.effects.filter(e => STAGE.includes(e.lightId) && e.endTime > e.startTime)))
    check('fix/neighbour: spliceVisualConcept keeps a scene that brushes a claimed span by 0.35 s or less (verbatim) and drops one that enters it further', (() => {
      const scene = (id: string, start: number, end: number): Effect => ({ id, lightId: 'a', type: EffectType.Color, startTime: start, endTime: end, parameters: { color: RED, brightness: 80, nativeEffectName: 'Twinkle' } })
      const claimed = [{ lightId: 'a', sectionIndex: 1, startTime: 20, endTime: 40 }]
      const base = [scene('before-30', 10, 20.3), scene('before-35', 10, 20.35), scene('before-40', 10, 20.4), scene('inside', 25, 30), scene('after-30', 39.7, 50), scene('after-50', 39.5, 50)]
      const out = spliceVisualConcept(base, { claimed, effects: [] }, () => 'n')
      const has = (id: string) => out.some(e => e.id === id)
      return has('before-30') && has('before-35') && has('after-30') && !has('before-40') && !has('inside') && !has('after-50') && out.find(e => e.id === 'before-30') === base[0]
    })())

    // ---- B3: section colours from scene cues, never the opening white accent ----
    check('fix/colour (default theme): no section is left without a palette colour (no fallback warnings) and the concept ran', onS.concept!.ok && onS.concept!.warnings.every(w => !/no palette colour/.test(w)), JSON.stringify(onS.concept!.warnings))
    check('fix/colour (default theme): each played section\'s concept colour is the colour its strips\' scene showed at mid-section (not the palette\'s first colour)', (() => {
      let compared = 0
      const colours = new Set<string>()
      const ok = playedS.every(s => {
        const mid = (s.startTime + s.endTime) / 2
        const hit = offS.effects.find(e => STAGE.includes(e.lightId) && !!e.parameters.color && e.startTime <= mid && e.endTime > mid)
        if (!hit) return true
        compared++
        const used = onS.effects.filter(e => tagged(e) && !!e.parameters.pulseFlash && e.startTime >= s.startTime - EPS && e.startTime < s.endTime - EPS)
        used.forEach(e => colours.add(keyOf(e.parameters.color!)))
        return used.length > 0 && used.every(e => keyOf(e.parameters.color!) === keyOf(hit.parameters.color!))
      })
      return ok && compared >= 6 && colours.size >= 2
    })())
    check('fix/colour (Advent): the peak section plays its own colour, not the white of its opening accent', (() => {
      const peak = onA.concept!.sections.find(s => s.tier === 'peak' && s.status === 'played')
      if (!peak) return false
      const used = onA.effects.filter(e => tagged(e) && !!e.parameters.pulseFlash && e.startTime >= peak.startTime - EPS && e.startTime < peak.endTime - EPS)
      return used.length > 0 && used.every(e => keyOf(e.parameters.color!) !== '255,255,255')
    })())
    check('fix/colour: sectionColours reads scene cues, skips the opening white accent of a peak, keeps white where it is the section\'s own colour, and has none for an empty section', (() => {
      const BLUE = { r: 30, g: 60, b: 255 }
      const WHITE = { r: 255, g: 255, b: 255 }
      const cue = (id: string, start: number, end: number, color: { r: number; g: number; b: number }, extra: Partial<Effect['parameters']> = {}): Effect => ({ id, lightId: 'a', type: EffectType.Color, startTime: start, endTime: end, parameters: { color, brightness: 80, ...extra } })
      const secs = [
        { startTime: 0, endTime: 10, tier: 'groove', groupId: 0 }, { startTime: 10, endTime: 30, tier: 'peak', groupId: 1 }, { startTime: 30, endTime: 40, tier: 'groove', groupId: 2 },
        { startTime: 40, endTime: 50, tier: 'groove', groupId: 3 }, { startTime: 50, endTime: 60, tier: 'peak', groupId: 4 },
      ]
      const fx = [
        cue('s0', 0, 10, BLUE, { nativeEffectName: 'Twinkle' }), cue('acc', 10, 11.5, WHITE), cue('pk', 11.5, 30, RED),
        cue('w', 30, 40, WHITE), cue('mine', 40, 50, GREEN, { visualConcept: true }), cue('acc2', 50, 51.5, WHITE),
      ]
      const colours = sectionColours(fx, new Set(['a']), secs)
      return colours.get(0)?.b === 255 && keyOf(colours.get(1)!) === keyOf(RED) && keyOf(colours.get(2)!) === '255,255,255' && !colours.has(3) && !colours.has(4)
    })())
    check('fix/colour: isOpeningWhiteAccent is true only for a plain white cue at the start of a peak section', (() => {
      const white = (start: number, extra: Partial<Effect['parameters']> = {}): Effect => ({ id: 'x', lightId: 'a', type: EffectType.Color, startTime: start, endTime: start + 1, parameters: { color: { r: 255, g: 255, b: 255 }, brightness: 100, ...extra } })
      const secs = [{ startTime: 10, endTime: 30, tier: 'peak' }, { startTime: 30, endTime: 50, tier: 'groove' }]
      return isOpeningWhiteAccent(white(10), secs) && isOpeningWhiteAccent(white(9.8), secs) && !isOpeningWhiteAccent(white(12), secs) && !isOpeningWhiteAccent(white(30), secs) && !isOpeningWhiteAccent(white(10, { nativeEffectName: 'Twinkle' }), secs) && !isOpeningWhiteAccent(white(10, { visualConcept: true }), secs)
    })())

    // ---- B4: the budget loop on a base whose splice changes the call count ----
    {
      const filler = (lightId: string, n: number, t0: number, step: number): Effect[] => Array.from({ length: n }, (_, i) => ({ id: `bf_${lightId}_${i}`, lightId, type: EffectType.Color, startTime: t0 + i * step, endTime: t0 + i * step + step * 0.6, parameters: { color: i % 2 ? RED : GREEN, brightness: 80 } }))
      const white = byName('White strip')
      const callsOf = (e: Effect[]) => estimateServiceCalls(e, rig, DURATION, undefined, undefined, true)
      let vcId = 0
      const run = (effects: Effect[]) => applyVisualConcepts({ mode: 'piano_keys', effects, lights: rig, allLights: rig, sections: songSections, timeline, onsets: songOnsets, bpm: BPM, duration: DURATION, density: 'sparse', pulseLockEnabled: false, palette: advent.colors, newId: () => `vc_${++vcId}` })
      const bad: string[] = []
      let swept = 0
      let tight = 0
      for (const stageN of [0, 40, 120, 250]) {
        for (const room of [40, 90, 200, 400]) {
          // filler cues ON a stage strip: the concept replaces them (the splice changes the grouping), plus filler on the white strip to set the room
          let n = 0
          const withStage = [...offA.effects, ...filler(STAGE[0], stageN, 3, 0.5)]
          while (callsOf([...withStage, ...filler(white, n, 1, 0.07)]) < CEILING - room && n < 3000) n += 10
          const effects = [...withStage, ...filler(white, n, 1, 0.07)]
          const out = run(effects)
          const r = out.report!
          const now = callsOf(out.effects)
          swept++
          const where = `stage ${stageN} room ${room}`
          if (!r.ok || r.notes < 50) bad.push(`${where}: not played (${r.reason})`)
          else if (now > CEILING || r.callsGrouped !== now) bad.push(`${where}: calls ${now} vs report ${r.callsGrouped} vs ceiling ${CEILING}`)
          else if (r.droppedBy.budget > 0 && now < CEILING - 15) bad.push(`${where}: budget drops with ${CEILING - now} calls of room left`)
          else if (r.droppedBy.budget > 0) tight++
        }
      }
      check('fix/budget: 16 tight bases (filler on a stage strip and on the white strip): the concept always plays, the exported count equals the report and stays under the ceiling', bad.length === 0 && swept === 16, bad.join(' | '))
      check('fix/budget: when notes are dropped by the budget the loop fills the ceiling to within 15 calls (bisecting between what fit and what overshot)', tight >= 8, `${tight} tight cases`)
      check('fix/budget: a base with no room at all (already at the ceiling) is left exactly as planned, with a reason, and never drops to zero cues when there is room', (() => {
        let n = 0
        while (callsOf(filler(white, n, 1, 0.07).concat(offA.effects)) < CEILING + 20 && n < 3000) n += 10
        const full = run([...offA.effects, ...filler(white, n, 1, 0.07)])
        return full.report !== null && !full.report.ok && full.effects.every(e => !tagged(e)) && full.report.reason.length > 0
      })())
    }

    // ---- I1: the planner's strip order is the order the UI shows ----
    {
      const uiOrder = pianoKeysRoles(rig, rig).stage.map(s => s.lightId)
      check('fix/order: the planner (given the whole rig, a hidden strip included) uses the order the Step 3 panel shows', JSON.stringify(onA.concept!.stage.map(s => s.lightId)) === JSON.stringify(uiOrder) && JSON.stringify(uiOrder) === JSON.stringify(STAGE) && JSON.stringify(pianoKeysRigStatus(rig).stage) === JSON.stringify(uiOrder.map(id => rig.find(l => l.id === id)!.name)))
      // strips with a 2D placement only (no 3D position), a hidden strip between them and a plug: the order comes from inference over the whole rig
      const flat = (id: string, name: string, x: number, extra: Partial<Light> = {}): Light => ({ id, name, type: LightType.GoveeStrip, entityId: `light.${id}`, position: { x, y: 100 }, ...extra })
      const rig2: Light[] = [flat('f1', 'Right', 300), flat('f2', 'Hidden', 150, { inShow: false }), flat('f3', 'Left', 100), flat('f4', 'Middle', 200), { id: 'p1', name: 'Plug', type: LightType.GeenioSocket, entityId: 'switch.p1', position: { x: 10, y: 10 } }]
      const isInShowLight = (l: Light) => l.inShow !== false
      const ui2 = pianoKeysRoles(rig2, rig2).stage.map(s => s.name)
      planId = 0
      const p2 = planShowDetailed({ lights: rig2, timeline, sections: songSections, bpm: BPM, duration: DURATION, theme: advent, density: 'sparse', premade: true, variation: 1, allowDeviceEffects: false, onsets: songOnsets, visualConcept: 'piano_keys', newId: () => `plan_${++planId}` })
      check('fix/order: the same holds for strips with a 2D placement only, a hidden strip between them and a plug', JSON.stringify(p2.concept!.stage.map(s => s.name)) === JSON.stringify(ui2) && ui2.length === 3, JSON.stringify({ planner: p2.concept!.stage.map(s => s.name), ui: ui2, inShowOnly: pianoKeysRoles(rig2.filter(isInShowLight), rig2.filter(isInShowLight)).stage.map(s => s.name) }))
      const storeSource = fs.readFileSync(path.join(process.cwd(), 'src/stores/timelineStore.ts'), 'utf8')
      check('fix/order: the store hands the planner the WHOLE rig (so the planner and the panel resolve the same placement)', /planShowDetailed\(\{\s*lights: lightsStore\.lights,/.test(storeSource))
    }

    // ---- I3: Pulse Lock counts a concept cue only when it really overlaps the section; the scene-swap loop skips a light the concept plays ----
    {
      let plId = 0
      const stripA = rig.filter(l => l.id === STAGE[0])
      const plInput = (lights: Light[], effects: Effect[], settings = pulseAll) => ({ effects, lights, sections: songSections, timeline, onsets: songOnsets as never, bpm: BPM, duration: DURATION, density: 'sparse' as const, settings, variation: 1, newId: () => `pl_${++plId}` })
      const baseRows = applyPulseLock(plInput(stripA, offA.effects.filter(e => e.lightId === STAGE[0]))).report.sections
      const k = baseRows.findIndex(row => row.lights >= 1 && row.pulsesKept > 0 && row.tier === 'groove')
      check('fix/pulselock: the strip alone pulses in some groove section when the concept is absent (the boundary test is not vacuous)', k >= 0, JSON.stringify(baseRows.map(r => [r.status, r.lights])))
      if (k >= 0) {
        const sec = songSections[k]
        const tail = (overlapBy: number): Effect => ({ id: 'vc_tail', lightId: STAGE[0], type: EffectType.Color, startTime: sec.endTime - overlapBy, endTime: sec.endTime + 3, parameters: { color: RED, brightness: 50, visualConcept: true, pulseFlash: true } })
        const rowsWith = (overlapBy: number) => applyPulseLock(plInput(stripA, [...offA.effects.filter(e => e.lightId === STAGE[0]), tail(overlapBy)])).report.sections[k]
        const brushed = rowsWith(0.003) // rounding of the cue times: not playing this section
        const playing = rowsWith(0.02)
        check('fix/pulselock: a concept cue that overlaps the section by 3 ms (rounding) does not stop Pulse Lock pulsing it', brushed.lights >= 1 && brushed.pulsesKept > 0, JSON.stringify(brushed))
        check('fix/pulselock: one that overlaps it by 20 ms does, and the reason names the visual concept', playing.lights === 0 && /visual concept/i.test(playing.reason), JSON.stringify(playing))
      }
      // two strips run scenes (Scene Choreography); the concept plays one of them in a section: the scene-swap fallback must leave that one alone
      const twoStrips = rig.filter(l => l.id === STAGE[0] || l.id === STAGE[1])
      const sceneBase = offS.effects.filter(e => e.lightId === STAGE[0] || e.lightId === STAGE[1])
      const pulseScenes = { ...pulseAll, sceneSections: 'pulse' as const }
      const baseScene = applyPulseLock(plInput(twoStrips, sceneBase, pulseScenes)).report.sections
      const ks = baseScene.findIndex(row => row.lights === 2 && row.pulsesKept > 0)
      check('fix/pulselock: with "pulse instead of the scene" both scene strips pulse in some section when no concept plays (not vacuous)', ks >= 0, JSON.stringify(baseScene.map(r => [r.status, r.lights])))
      if (ks >= 0) {
        const sec = songSections[ks]
        const mine: Effect = { id: 'vc_mid', lightId: STAGE[1], type: EffectType.Color, startTime: sec.startTime + 2, endTime: sec.startTime + 4, parameters: { color: RED, brightness: 60, visualConcept: true, pulseFlash: true } }
        const result = applyPulseLock(plInput(twoStrips, [...sceneBase, mine], pulseScenes))
        const row = result.report.sections[ks]
        const ownPulses = result.effects.filter(e => e.lightId === STAGE[1] && !e.parameters.visualConcept && !!e.parameters.pulseFlash && e.startTime >= sec.startTime - EPS && e.startTime < sec.endTime - EPS)
        check('fix/pulselock: the scene-swap fallback leaves the strip the concept plays alone (one light pulses, none of Pulse Lock\'s cues on that strip)', row.lights === 1 && ownPulses.length === 0, JSON.stringify({ row, ownPulses: ownPulses.length }))
      }
    }

    // ---- I8: an analysis with pitches but no pitch confidence says so ----
    {
      let vcId = 0
      const run = (onsets: ReadonlyArray<Record<string, unknown>>) => applyVisualConcepts({ mode: 'piano_keys', effects: offA.effects, lights: rig, allLights: rig, sections: songSections, timeline, onsets: onsets as never, bpm: BPM, duration: DURATION, density: 'sparse', palette: advent.colors, newId: () => `vc_${++vcId}` })
      const stale = run(songOnsets.map(o => ({ time: o.time, strength: o.strength, pitchHz: o.pitchHz })))
      check('fix/reanalyse: pitches but no pitch confidence anywhere: the report asks for a re-analysis and the summary carries the sentence', stale.report!.needsReanalysis && stale.report!.warnings.includes(VISUAL_CONCEPT_REANALYSE_WARNING) && summarizeVisualConcept(stale.report).includes(VISUAL_CONCEPT_REANALYSE_WARNING) && /Re-analyse this song for better pitch tracking/.test(VISUAL_CONCEPT_REANALYSE_WARNING))
      check('fix/reanalyse: the concept still plays that analysis (unknown confidence counts as 0.5), it only warns', stale.report!.ok && stale.report!.notes > 100)
      check('fix/reanalyse: no warning when the analysis has pitch confidence, when only one onset has it, or when there is no pitch at all', (() => {
        const withConf = run(songOnsets)
        const one = run(songOnsets.map((o, i) => (i === 5 ? o : { time: o.time, strength: o.strength, pitchHz: o.pitchHz })))
        const noPitch = run(songOnsets.map(o => ({ time: o.time, strength: o.strength, bassStrength: 50, midStrength: 40, highStrength: 30 })))
        return !withConf.report!.needsReanalysis && !one.report!.needsReanalysis && !noPitch.report!.needsReanalysis && ![withConf, one, noPitch].some(o => o.report!.warnings.includes(VISUAL_CONCEPT_REANALYSE_WARNING))
      })())
      const styleControls = fs.readFileSync(path.join(process.cwd(), 'src/components/ShowStyleControls.vue'), 'utf8')
      check('fix/reanalyse: Step 3 shows the sentence on its own line, and not twice', /data-testid="visual-concept-reanalyse"/.test(styleControls) && /needsReanalysis/.test(styleControls) && /filter\(line => line !== VISUAL_CONCEPT_REANALYSE_WARNING\)/.test(styleControls))
    }

    // ---- showNormalize: pitch confidence and band strengths on a saved analysis ----
    {
      const back = (onsets: unknown[]) => load({ analysisResult: { duration: 10, bpm: 120, timeline: [], sections: [], onsets } }).analysisResult?.onsets
      const o = back([
        { time: 1, strength: 50, pitchHz: 440, pitchConfidence: -0.5 }, { time: 2, strength: 50, pitchHz: 440, pitchConfidence: 'high' }, { time: 3, strength: 50, pitchHz: 440, pitchConfidence: null },
        { time: 4, strength: 50, pitchHz: 440, pitchConfidence: 0.25, bassStrength: -5, midStrength: 500, highStrength: 40 },
      ])
      check('fix/normalize: a negative pitch confidence clamps to 0, a string or null confidence is dropped (undefined, not NaN), 0.25 stays', !!o && o[0].pitchConfidence === 0 && o[1].pitchConfidence === undefined && o[2].pitchConfidence === undefined && o[3].pitchConfidence === 0.25 && !('pitchConfidence' in o[1]))
      check('fix/normalize: band strengths clamp to 0..100', !!o && o[3].bassStrength === 0 && o[3].midStrength === 100 && o[3].highStrength === 40)
    }

    // ---- the summary and the panel ----
    {
      const snap = (visualConcept: 'piano_keys' | 'off') => ({ settings: settingsOf(visualConcept), effectCount: 10, callCount: 20, pulsesKept: 3, timelineHash: 'abcdef0123456789' }) as Parameters<typeof formatGeneratedShowSummary>[0]
      check('fix/summary: the generated-show line marks Piano keys "(inactive)" when the report says it did nothing, and not otherwise', /Visual concept: Piano keys \(inactive\)/.test(formatGeneratedShowSummary(snap('piano_keys'), undefined, { ok: false })) && !/inactive/.test(formatGeneratedShowSummary(snap('piano_keys'), undefined, { ok: true })) && !/inactive/.test(formatGeneratedShowSummary(snap('piano_keys'))) && !/inactive/.test(formatGeneratedShowSummary(snap('piano_keys'), undefined, null)) && !/Visual concept/.test(formatGeneratedShowSummary(snap('off'), undefined, { ok: false })))

      // a groove section whose confident pitches are flat plays by the band tilt; the panel's number must not count it
      const target = songSections[3]
      let bandIndex = 0
      const BANDS = [{ bassStrength: 80, midStrength: 20, highStrength: 5 }, { bassStrength: 10, midStrength: 80, highStrength: 20 }, { bassStrength: 5, midStrength: 20, highStrength: 90 }]
      const mixedOnsets = songOnsets.map(o => (o.time >= target.startTime && o.time < target.endTime ? { ...o, pitchHz: 440 * (1 + (o.time % 0.01)), ...BANDS[bandIndex++ % 3] } : o))
      const p = planWith('piano_keys', { onsets: mixedOnsets })
      const model = buildSyncPanel({ cues: p.effects, lights: rig, analysis: { duration: DURATION, timeline, onsets: mixedOnsets as never }, sections: songSections, visualConcept: 'piano_keys' })
      const row = model.rows.find(r => r.id === 'concept')
      check('fix/panel: one section plays by the band tilt, and the report says so', p.concept!.fallbackSections === 1 && p.concept!.sections.find(s => s.index === 3)?.fallbackReason === 'flat_pitch', JSON.stringify(p.concept!.sections.filter(s => s.fallback)))
      check('fix/panel: the Piano keys row compares the target with the pitched sections only, names how many, and says the tilt section is left out (with the whole-show number)', !!row && /pitched sections?:/.test(row.detail) && /1 section follows the band tilt instead of the pitch and (is|are) left out of that number \(whole show: rho [\d.-]+\)/.test(row.detail) && /rho [\d.-]+/.test(row.value), JSON.stringify(row))
      check('fix/panel: the sync key changes when a strip is moved in the 3D view while the Piano keys row is on, and not when only the base score is shown', (() => {
        const input = { cues: p.effects, lights: rig, analysis: { duration: DURATION, timeline, onsets: mixedOnsets as never }, sections: songSections, visualConcept: 'piano_keys' as const }
        const moved = rig.map(l => (l.id === STAGE[0] ? { ...l, position3d: { x: 99, y: 2, z: 0 } } : l))
        const renamed = rig.map(l => (l.id === STAGE[0] ? { ...l, name: 'Renamed strip' } : l))
        const plainInput = { cues: off.effects, lights: rig, analysis: input.analysis, sections: songSections }
        return syncPanelKey(input) !== syncPanelKey({ ...input, lights: moved }) && syncPanelKey(input) !== syncPanelKey({ ...input, lights: renamed })
          && syncPanelKey(plainInput) === syncPanelKey({ ...plainInput, lights: renamed })
      })())
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// 12. fix round: the new-song rule, identical values, and the wiring that cannot run headless (a Vue watcher, a Pinia action)
{
  check('fix/new song: a concept the user has not touched goes back to off, a chosen one stays, off stays off', visualConceptForNewSong('piano_keys', false) === 'off' && visualConceptForNewSong('piano_keys', true) === 'piano_keys' && visualConceptForNewSong('off', false) === 'off' && visualConceptForNewSong('off', true) === 'off' && visualConceptForNewSong('junk' as never, true) === 'off')
  const sameBin = (values: number[], bins: number) => {
    const out = binByQuantile(values, bins, 0.05)
    return values.every((a, i) => values.every((b, j) => a !== b || out[i] === out[j]))
  }
  check('fix/binByQuantile: identical values always share one bin (no cut between equal values)', sameBin([3, 3, 3, 3, 3, 3, 3, 3], 4) && sameBin([1, 1, 1, 1, 2, 2, 2, 2], 4) && sameBin([1, 1, 1, 2, 2, 2, 3, 3, 3], 6) && sameBin([1, 1, 2, 3, 3, 3, 3, 4], 5))
  check('fix/binByQuantile: equal values only: one bin for all of them (the other strips stay dark rather than splitting a pitch)', new Set(binByQuantile([3, 3, 3, 3], 4, 0.05)).size === 1)
  // ---- reserved windows: a scene cue that only brushes a section is the neighbour's ----
  check('fix/reserved: a scene cue that overlaps a section by no more than the slack is reserved, one that enters it further or misses it is not, and a light off the stage is ignored', (() => {
    const scene = (light: string, start: number, end: number): Effect => ({ id: `s${start}`, lightId: light, type: EffectType.Color, startTime: start, endTime: end, parameters: { color: { r: 10, g: 20, b: 30 }, brightness: 70, nativeEffectName: 'Twinkle' } })
    const secs = [{ startTime: 10, endTime: 30, tier: 'peak' as const }, { startTime: 30, endTime: 50, tier: 'groove' as const }]
    const w = conceptReservedWindows([scene('a', 8.8, 10.2), scene('a', 9, 12), scene('a', 5, 9), scene('zz', 8.8, 10.2)], new Set(['a']), secs)
    return w.length === 1 && w[0].lightId === 'a' && w[0].startTime === 8.8 && w[0].endTime === 10.2
  })())

  // ---- the budget search, with synthetic counts (the real count is not linear, so the search must not assume it) ----
  {
    const table = (counts: Record<number, number>, base = 40, failAt: number[] = []) => (budget: number) => ({ ok: !failAt.includes(budget), calls: counts[budget] ?? base + budget, value: `b${budget}` })
    const linear = searchCueBudget(100, 40, table({}))
    check('fix/budget search: a linear count lands on the limit at the first try', linear.best?.value === 'b60' && linear.best.calls === 100 && linear.tried.join() === '60' && linear.failure === null)
    const wobbly = searchCueBudget(100, 40, table({ 60: 90, 70: 130, 65: 80, 67: 85, 68: 84, 69: 130 }))
    check('fix/budget search: the biggest show that fits is kept even when a later try fits with fewer calls', wobbly.best?.value === 'b60' && wobbly.best.calls === 90 && wobbly.tried.join() === '60,70,65,67,68,69', JSON.stringify([wobbly.best, wobbly.tried]))
    const exactAfterOver = searchCueBudget(100, 40, table({ 60: 130, 30: 100 }))
    check('fix/budget search: an exact fit after an overshoot ends the search', exactAfterOver.tried.join() === '60,30' && exactAfterOver.best?.calls === 100, JSON.stringify(exactAfterOver.tried))
    const failLater = searchCueBudget(100, 40, table({ 60: 90, 70: 130 }, 40, [65]))
    check('fix/budget search: a size that writes nothing ends the search and never replaces a size that fits', failLater.best?.value === 'b60' && failLater.best.ok && failLater.failure?.value === 'b65' && failLater.tried.join() === '60,70,65', JSON.stringify([failLater.best, failLater.failure, failLater.tried]))
    const failFirst = searchCueBudget(100, 40, table({}, 40, [60]))
    check('fix/budget search: when the first size writes nothing there is no best, and the failure is kept', failFirst.best === null && failFirst.failure?.value === 'b60' && failFirst.tried.join() === '60')
    const heavy = searchCueBudget(100, 90, table({ 10: 190, 5: 95 }, 90))
    check('fix/budget search: an overshoot bigger than the budget halves it instead of clamping to 0', heavy.tried.slice(0, 2).join() === '10,5' && heavy.best !== null && heavy.best.calls <= 100 && heavy.best.calls >= 95, JSON.stringify([heavy.best, heavy.tried]))
    const noRoom = searchCueBudget(100, 130, table({}, 130))
    check('fix/budget search: a base show already over the limit starts at 0 and never goes below it', noRoom.tried.join() === '0' && noRoom.best === null, JSON.stringify(noRoom))
    const cap = searchCueBudget(1000, 0, (budget: number) => ({ ok: true, calls: budget % 2 === 0 ? 5000 : 3, value: budget }), 3)
    check('fix/budget search: it stops after the pass limit', cap.tried.length <= 3)
  }

  const read = (file: string) => fs.readFileSync(path.join(process.cwd(), file), 'utf8')
  const panelVue = read('src/components/ShowSyncPanel.vue')
  check('fix/wiring: the sync panel rebuilds when a strip is moved or renamed and when the generated concept changes', /lightsSignature\(lightsStore\.lights, true\)/.test(panelVue) && /showSections, timelineStore\.lastGenerated\?\.settings\.visualConcept \?\? 'off'\]/.test(panelVue))
  const uploader = read('src/components/AudioUploader.vue')
  check('fix/wiring: a new song resets an untouched concept and says so', /resetVisualConceptForNewSong\(\)/.test(uploader) && /data-testid="concept-reset-note"/.test(uploader) && /conceptNote/.test(uploader))
  const store = read('src/stores/timelineStore.ts')
  check('fix/wiring: a user choice marks the concept edited, a load does not', /chooseVisualConcept\(value: unknown\) \{[\s\S]{0,160}visualConceptEdited = true/.test(store) && /setVisualConcept\([^)]*\) \{[\s\S]{0,200}visualConceptEdited = false/.test(store) && /visualConceptForNewSong\(this\.visualConcept, this\.visualConceptEdited\)/.test(store))
  const controls = read('src/components/ShowStyleControls.vue')
  check('fix/wiring: the style controls choose through the store and show the re-analyse note', /chooseVisualConcept\(value\)/.test(controls) && /v-if="timelineStore\.conceptReport\?\.needsReanalysis"/.test(controls) && /data-testid="visual-concept-reanalyse"/.test(controls))
}
console.log(`concepts checks: ${passed} passed, ${failed} failed (${passed + failed} total)`)
if (failed > 0) process.exit(1)
