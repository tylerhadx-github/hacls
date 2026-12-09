/**
 * Headless checks for Pulse Lock "scene sections" (`PulseLockSettings.sceneSections`, `src/services/pulseSceneSections.ts`,
 * wired in `pulseLock.ts`; see "Scene sections" in docs/delivery/pulse-lock.md). Run with `yarn check:scenepulse`.
 * No audio, no network, no Home Assistant, no hardware.
 *
 * Fixture (`scenepulse.fixture.ts`): a Carol-like song (133 s, 152 BPM, 3/4 ostinato) on the 10-light house rig of the live
 * walkthrough (three strips with a Govee cloud scene entity, the H6176 strip out of the show, a LIFX lamp, three
 * cloud-only lamps, two switches), Scene Choreography, Normal density, Pulse Lock on, all sections. When
 * `C:\Windows\Temp\pulselock-s4\s3-carol.json` (or `$env:PULSE_ANALYSIS`) exists the real Carol analysis runs too.
 *
 * What it proves: `keep` (and an absent setting) is bit-identical to before the setting existed (frozen plan hashes taken
 * from the code before it); `pulse` switches exactly the sections that were skipped only because the strips ran scenes;
 * a switched strip has no scene cue left in its section, flashes on the local entity in the section colour, and the
 * scene entity is not called there; other sections, other lights, music modes and mixed sections are untouched; cloud
 * cues and calls never increase; the call ceiling, the per-transport budgets, LIFX spacing, In show and "plugs never
 * pulse" hold (also under a forced tight budget, where a section that loses its pulses keeps its scene); the setting is
 * validated, saved and part of the stale snapshot; and the sync score improves.
 */
import fs from 'node:fs'
import path from 'node:path'
import { YamlGenerator } from '../src/services/yamlGenerator'
import { estimateCallsByTransport, estimateServiceCalls, evaluateCallEstimateWarning } from '../src/services/showCallEstimate'
import {
  SCENE_CHOREOGRAPHY_THEME, arePlanSettingsEqual, computeTimelineHash, diffPlanSettings, normalizePlanSettings, planSettingsFor, planShowDetailed,
  sanitizeGeneratedShowSnapshot, shouldGroupCalls, type PlanShowInput,
} from '../src/services/planShow'
import { normalizeShow } from '../src/services/showNormalize'
import {
  DEFAULT_PULSE_LOCK_SETTINGS, LEGACY_PULSE_LOCK_SETTINGS, SLOW_LIGHT_MIN_PULSE_SPACING, applyPulseLock, isDefaultPulseLockSettings,
  isLegacyPulseLockSettings, pulseEligibility, sanitizePulseLockSettings, summarizePulseLock, type PulseLockReport, type PulseLockSettings,
} from '../src/services/pulseLock'
import { SCENE_SECTIONS_MODES, SCENE_SECTIONS_LABELS, isDroppableSceneCue, plainColorFromScene } from '../src/services/pulseSceneSections'
import { lockedCueBudget } from '../src/services/sceneChoreographer'
import { CLOUD_WINDOW_SECONDS, maxCallsInWindow } from '../src/services/transportLimiter'
import { beatTimesFromTimeline, scoreShowSync } from '../src/services/showSyncScore'
import { cuesInShow, showLights } from '../src/services/lightsInShow'
import { deriveSections, labelSections, sectionsAreUsable, splitSectionsByPhrase, type ShowSection } from '../src/services/songStructure'
import type { PulseOnset } from '../src/services/pulseExtractor'
import { COLOR_THEMES, getLatencyClass, getTransportType, type Effect, type ExportConfig, type Light, type TimelinePoint } from '../src/types/models'
import { BEAT, BPM, DURATION, SCENE_STRIP_IDS, buildRig, onsets, sections, timeline } from './scenepulse.fixture'

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) passed++
  else {
    failed++
    console.error(`FAIL ${name}${detail ? `: ${detail}` : ''}`)
  }
}

// Any use of Math.random fails the run (determinism is part of the contract).
Math.random = () => { throw new Error('Math.random must not be used') }

const theme = COLOR_THEMES.find(t => t.name === SCENE_CHOREOGRAPHY_THEME)!
const DENSITIES = ['sparse', 'normal', 'dense'] as const
type Density = (typeof DENSITIES)[number]

const settingsOf = (extra: Partial<PulseLockSettings> = {}): PulseLockSettings => ({ ...DEFAULT_PULSE_LOCK_SETTINGS, enabled: true, scope: 'all', ...extra })
const KEEP = settingsOf()
const PULSE = settingsOf({ sceneSections: 'pulse' })

interface Song { timeline: TimelinePoint[]; sections: ShowSection[]; bpm: number; duration: number; onsets: PulseOnset[] }
const synthetic: Song = { timeline, sections, bpm: BPM, duration: DURATION, onsets }
interface PlanOpts { premade?: boolean; variation?: number; density?: Density; pulse?: PulseLockSettings; base?: boolean }
const planOn = (song: Song, rig: Light[], opts: PlanOpts = {}) => {
  let n = 0
  const input: PlanShowInput = {
    lights: rig, timeline: song.timeline, sections: song.sections, bpm: song.bpm, duration: song.duration, theme,
    density: opts.density ?? 'normal', premade: opts.premade ?? true, variation: opts.variation ?? 1, allowDeviceEffects: false,
    pulseLock: opts.pulse, onsets: song.onsets, newId: () => `sp_${++n}`,
    ...(opts.base ? { pulseLockBase: true } : {}),
  }
  return planShowDetailed(input)
}
const plan = (rig: Light[], opts: PlanOpts = {}) => planOn(synthetic, rig, opts)
const report = (r: ReturnType<typeof plan>): PulseLockReport => r.pulse as PulseLockReport

// ---------- helpers ----------
const keyOf = (e: Effect) => `${e.lightId}|${e.startTime}|${e.endTime}|${e.type}|${JSON.stringify(e.parameters)}`
const sortedKeys = (list: readonly Effect[]) => list.map(keyOf).sort()
const sameCues = (a: readonly Effect[], b: readonly Effect[]) => JSON.stringify(sortedKeys(a)) === JSON.stringify(sortedKeys(b))
const isScene = (e: Effect) => !!e.parameters.nativeEffectName && !e.parameters.goveeMusicMode && !e.parameters.lifxEffect
const isFlash = (e: Effect) => !!e.parameters.pulseFlash
const mid = (e: Effect) => (e.startTime + e.endTime) / 2
const inSection = (e: Effect, s: ShowSection) => mid(e) >= s.startTime && mid(e) < s.endTime
const hashOf = (r: ReturnType<typeof plan>) => computeTimelineHash(r.effects)

const CONFIG: ExportConfig = { mqttTopic: 'fixture/topic', scriptName: 'Scene Pulse Fixture', transitionSpeed: 0.3 }
const exportYaml = (rig: Light[], effects: Effect[], duration: number, groupCalls = true) =>
  new YamlGenerator().generateScriptOnly(rig, effects, { ...CONFIG, groupCalls }, duration)
interface Call { t: number; service: string; entities: string[]; data: string }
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
    if (service) {
      current = { t: t + phase, service: service[1], entities: [], data: '' }
      calls.push(current)
      inList = false
      inData = false
      continue
    }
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

/** The per-transport call numbers of a planned show, through the same estimate the designer displays. */
const breakdownOf = (rig: Light[], r: ReturnType<typeof plan>, twoLane = false) =>
  estimateCallsByTransport(r.effects, rig, DURATION, undefined, undefined, { groupCalls: twoLane || shouldGroupCalls({ theme, effects: r.effects }), twoLane })
const cloudPeak = (b: ReturnType<typeof breakdownOf>) =>
  Math.max(0, ...Object.values(b.cloudTimesByEntity ?? {}).map(times => maxCallsInWindow(times, CLOUD_WINDOW_SECONDS)))

// ===========================================================================================================
// 1. settings: validation, persistence, stale snapshot
// ===========================================================================================================
check('settings: the new-show default and the legacy settings have no sceneSections key (keep is the default)',
  !('sceneSections' in DEFAULT_PULSE_LOCK_SETTINGS) && !('sceneSections' in LEGACY_PULSE_LOCK_SETTINGS))
check('settings: the modes are keep and pulse, with labels for the select',
  JSON.stringify(SCENE_SECTIONS_MODES) === '["keep","pulse"]' && SCENE_SECTIONS_LABELS.keep === 'Keep scenes' && SCENE_SECTIONS_LABELS.pulse === 'Pulse on notes instead')
check('sanitizer: "pulse" is kept', sanitizePulseLockSettings({ ...KEEP, sceneSections: 'pulse' }).sceneSections === 'pulse')
check('sanitizer: "keep" is omitted (so a show saved with the default is byte-identical to one saved before the setting)',
  !('sceneSections' in sanitizePulseLockSettings({ ...KEEP, sceneSections: 'keep' }))
  && JSON.stringify(sanitizePulseLockSettings({ ...KEEP, sceneSections: 'keep' })) === JSON.stringify(sanitizePulseLockSettings(KEEP)))
for (const junk of ['PULSE', 'Pulse', ' pulse', 'on', '', 'both', 1, true, null, undefined, {}, ['pulse']]) {
  check(`sanitizer: ${JSON.stringify(junk) ?? 'undefined'} is dropped (keep)`, !('sceneSections' in sanitizePulseLockSettings({ ...KEEP, sceneSections: junk })))
}
check('sanitizer: idempotent with the setting on', JSON.stringify(sanitizePulseLockSettings(sanitizePulseLockSettings(PULSE))) === JSON.stringify(sanitizePulseLockSettings(PULSE)))
check('sanitizer: routing and scene sections are independent',
  (() => { const s = sanitizePulseLockSettings({ ...KEEP, bandRouting: 'auto', sceneSections: 'pulse' }); return s.bandRouting === 'auto' && s.sceneSections === 'pulse' })())
check('settings: a file saved with scene sections on is neither the default nor the legacy settings (it is stored)',
  !isDefaultPulseLockSettings({ ...DEFAULT_PULSE_LOCK_SETTINGS, sceneSections: 'pulse' }) && !isLegacyPulseLockSettings({ ...LEGACY_PULSE_LOCK_SETTINGS, sceneSections: 'pulse' }))
check('settings: "keep" written explicitly is still the default / the legacy settings',
  isDefaultPulseLockSettings({ ...DEFAULT_PULSE_LOCK_SETTINGS, sceneSections: 'keep' }) && isLegacyPulseLockSettings({ ...LEGACY_PULSE_LOCK_SETTINGS, sceneSections: 'keep' }))
{
  const rawShow = (pulseLock?: unknown) => ({
    id: 'scene_pulse', name: 'Scene pulse', updatedAt: '2026-12-04T00:00:00.000Z', duration: 10, bpm: 120,
    analysisResult: { duration: 10, bpm: 120, timeline: [], sections: [] }, lights: [], effects: [], globalEffects: [], pulseLock,
  })
  const loaded = (stored?: unknown) => normalizeShow(JSON.parse(JSON.stringify(rawShow(stored)))).pulseLock
  check('showNormalize: a saved show keeps sceneSections "pulse" through save and load', loaded(PULSE)?.sceneSections === 'pulse' && loaded(PULSE)?.enabled === true)
  check('showNormalize: junk sceneSections in a file is dropped on load', !('sceneSections' in (loaded({ ...KEEP, sceneSections: 'everything' }) as PulseLockSettings)))
  check('showNormalize: "keep" written in a file is omitted on load', !('sceneSections' in (loaded({ ...KEEP, sceneSections: 'keep' }) as PulseLockSettings)))
  check('showNormalize: a legacy off show with scene sections on is not mistaken for "no settings" (it is stored)',
    loaded({ ...LEGACY_PULSE_LOCK_SETTINGS, sceneSections: 'pulse' })?.sceneSections === 'pulse')
  check('showNormalize: a legacy off show with nothing stored still has no pulseLock key', loaded(undefined) === undefined && loaded({ ...LEGACY_PULSE_LOCK_SETTINGS, sceneSections: 'keep' }) === undefined)
}
{
  const controls = { songKey: 's', themeName: SCENE_CHOREOGRAPHY_THEME, density: 'normal' as const, premade: true, variation: 1, allowDeviceEffects: false, sceneAllowlist: [] as string[], lights: buildRig() }
  const keepSnap = planSettingsFor({ ...controls, pulseLock: KEEP })
  const pulseSnap = planSettingsFor({ ...controls, pulseLock: PULSE })
  check('snapshot: switching to "pulse on notes" makes Step 3 stale', diffPlanSettings(keepSnap, pulseSnap).includes('pulse lock') && !arePlanSettingsEqual(keepSnap, pulseSnap))
  check('snapshot: switching back to "keep scenes" is stale again, and the same setting is not stale',
    diffPlanSettings(pulseSnap, keepSnap).includes('pulse lock') && arePlanSettingsEqual(pulseSnap, planSettingsFor({ ...controls, pulseLock: PULSE })))
  check('snapshot: the setting is part of the stored snapshot and survives normalize and a save/load round trip',
    normalizePlanSettings(pulseSnap).pulseLock.sceneSections === 'pulse'
    && sanitizeGeneratedShowSnapshot(JSON.parse(JSON.stringify({ settings: pulseSnap, effectCount: 1, callCount: 1, pulsesKept: 1, timelineHash: 'abcdef0123456789' })))?.settings.pulseLock.sceneSections === 'pulse')
  check('snapshot: a snapshot saved before the setting (no key) never goes stale because of it', arePlanSettingsEqual(normalizePlanSettings({ ...keepSnap, pulseLock: JSON.parse(JSON.stringify(KEEP)) }), keepSnap))
}
{
  const read = (p: string) => fs.readFileSync(path.resolve(process.cwd(), p), 'utf8')
  const controls = read('src/components/ShowStyleControls.vue')
  const calls = ['src/services/showSyncScore.ts', 'src/services/showSyncPanel.ts', 'src/components/ShowSyncPanel.vue']
  check('wiring (source text): ShowStyleControls has the select with both modes, the labels and the hint',
    /data-testid="pulse-scene-sections"/.test(controls) && /aria-label="Scene sections"/.test(controls) && /SCENE_SECTIONS_MODES/.test(controls)
    && /SCENE_SECTIONS_LABELS\[mode\]/.test(controls) && /SCENE_SECTIONS_HINT/.test(controls) && /sceneSections: \(\$event\.target as HTMLSelectElement\)\.value as SceneSectionsMode/.test(controls))
  check('wiring (source text): the select reads the stored mode, defaulting to keep, and edits go through updatePulseLock',
    /pulse\.sceneSections \?\? 'keep'/.test(controls) && /const setPulse = \(changes: Partial<PulseLockSettings>\) => timelineStore\.updatePulseLock\(changes\)/.test(controls))
  check('wiring (source text): the sync score and its panel know nothing about scene sections (unaffected)', calls.every(file => !/sceneSections|scene sections/i.test(read(file))))
}

// ===========================================================================================================
// 2. keep is bit-identical to before the setting (frozen hashes taken from the code BEFORE it existed)
// ===========================================================================================================
// Updated 2026-12-08: palette-locked strip motion decorates segmented strip cues (Scroll/Wave + segmentColors).
const FROZEN_SYNTH: Record<string, string> = {
  'scene|v1|sparse|all|premade': '027f614d2d7efca9',
  'scene|v1|sparse|all|plain': '1f4b195a9524b80a',
  'scene|v1|sparse|peaks|premade': '027f614d2d7efca9',
  'scene|v1|sparse|peaks|plain': '85401ceaee69319e',
  'scene|v1|normal|all|premade': '027f614d2d7efca9',
  'scene|v1|normal|all|plain': '7ca0fb386a32216f',
  'scene|v1|normal|peaks|premade': '027f614d2d7efca9',
  'scene|v1|normal|peaks|plain': '9aac2e0f209a9a14',
  'scene|v2|sparse|all|premade': '198162b6fcb6a37d',
  'scene|v2|sparse|all|plain': '9a9c124c25a873a4',
  'scene|v2|sparse|peaks|premade': '198162b6fcb6a37d',
  'scene|v2|sparse|peaks|plain': 'dcf39d4b505720e7',
  'scene|v2|normal|all|premade': '198162b6fcb6a37d',
  'scene|v2|normal|all|plain': '219b794ad7634d89',
  'scene|v2|normal|peaks|premade': '198162b6fcb6a37d',
  'scene|v2|normal|peaks|plain': '479d1893101fced8',
  'scene|v3|sparse|all|premade': 'b5dd80fe6e557bf1',
  'scene|v3|sparse|all|plain': '62398caff93d16d3',
  'scene|v3|sparse|peaks|premade': 'b5dd80fe6e557bf1',
  'scene|v3|sparse|peaks|plain': 'c91c4a8205f5410d',
  'scene|v3|normal|all|premade': 'b5dd80fe6e557bf1',
  'scene|v3|normal|all|plain': 'e8682f418b4e7626',
  'scene|v3|normal|peaks|premade': 'b5dd80fe6e557bf1',
  'scene|v3|normal|peaks|plain': 'ee8c421c715dcb9b',
  'music|v1|sparse|all|premade': '03f74b95e09045ed',
  'music|v1|sparse|all|plain': '797353db81030ff3',
  'music|v1|sparse|peaks|premade': '03f74b95e09045ed',
  'music|v1|sparse|peaks|plain': 'e34189a9871e08a5',
  'music|v1|normal|all|premade': '03f74b95e09045ed',
  'music|v1|normal|all|plain': 'a00aa80be0658034',
  'music|v1|normal|peaks|premade': '03f74b95e09045ed',
  'music|v1|normal|peaks|plain': '343f4a544332e2df',
  'music|v2|sparse|all|premade': 'e55a58403ca5c714',
  'music|v2|sparse|all|plain': '3d74521d7525e2b1',
  'music|v2|sparse|peaks|premade': 'e55a58403ca5c714',
  'music|v2|sparse|peaks|plain': 'e037e6cc821266b4',
  'music|v2|normal|all|premade': 'e55a58403ca5c714',
  'music|v2|normal|all|plain': 'b4406e7fddd2cf9c',
  'music|v2|normal|peaks|premade': 'e55a58403ca5c714',
  'music|v2|normal|peaks|plain': '05465418dfc8a433',
  'music|v3|sparse|all|premade': 'c00308e80ff57b14',
  'music|v3|sparse|all|plain': 'c542f5d084db9b78',
  'music|v3|sparse|peaks|premade': 'c00308e80ff57b14',
  'music|v3|sparse|peaks|plain': '683511b5aaaa18de',
  'music|v3|normal|all|premade': 'c00308e80ff57b14',
  'music|v3|normal|all|plain': 'a271e76ec2497ac9',
  'music|v3|normal|peaks|premade': 'c00308e80ff57b14',
  'music|v3|normal|peaks|plain': '11c9fdff81b3cf78',
}
const FROZEN_CAROL: Record<string, string> = {
  'carol-scene|v1|normal|all|premade': '8cd32763efc459f4',
  'carol-scene|v1|normal|all|plain': '2e4735a7af374dab',
  'carol-scene|v2|normal|all|premade': '45149591212227dd',
  'carol-scene|v2|normal|all|plain': '2cfa6b83fef208c8',
  'carol-scene|v3|normal|all|premade': '93c57e022efd50e2',
  'carol-scene|v3|normal|all|plain': 'c3e6ad6686222011',
  'carol-music|v1|normal|all|premade': '8e5ef8e0da50c344',
  'carol-music|v1|normal|all|plain': '50dc7ff64e1e7a46',
  'carol-music|v2|normal|all|premade': 'bef8fe3067e4107f',
  'carol-music|v2|normal|all|plain': '3a0d67408d183278',
  'carol-music|v3|normal|all|premade': '0dc67761517161c1',
  'carol-music|v3|normal|all|plain': '644341653a9f2a16',
}
{
  let compared = 0
  for (const music of [false, true]) for (const variation of [1, 2, 3]) for (const density of ['sparse', 'normal'] as const) for (const scope of ['all', 'peaks'] as const) for (const premade of [true, false]) {
    const key = `${music ? 'music' : 'scene'}|v${variation}|${density}|${scope}|${premade ? 'premade' : 'plain'}`
    const rig = buildRig({ music })
    const absent = plan(rig, { premade, variation, density, pulse: settingsOf({ scope }) })
    const explicit = plan(rig, { premade, variation, density, pulse: { ...settingsOf({ scope }), sceneSections: 'keep' } })
    check(`keep ${key}: the plan equals the frozen pre-setting hash`, hashOf(absent) === FROZEN_SYNTH[key], `${hashOf(absent)} vs ${FROZEN_SYNTH[key]}`)
    check(`keep ${key}: an explicit "keep" is the same plan as an absent setting, and the report has no sceneSections`,
      hashOf(explicit) === hashOf(absent) && !('sceneSections' in report(absent)) && !('sceneSections' in report(explicit)))
    compared++
  }
  check('keep: all 48 combinations of rig, variation, density, scope and premade were compared with frozen hashes', compared === 48 && Object.keys(FROZEN_SYNTH).length === 48)
  // Pulse Lock off: the setting changes nothing at all
  const rigScene = buildRig()
  const offPlain = plan(rigScene, { pulse: undefined })
  const offWithSetting = plan(rigScene, { pulse: { ...PULSE, enabled: false } })
  check('pulse lock off: sceneSections "pulse" changes nothing (same cues, no report)', hashOf(offPlain) === hashOf(offWithSetting) && report(offWithSetting)?.enabled !== true)
}

// ===========================================================================================================
// 3. pulse mode on the live-walkthrough rig (scene-only strips, Scene Choreography, premade, Normal, all sections)
// ===========================================================================================================
const rigScene = buildRig()
const lightsInShow = showLights(rigScene)
const keepPlan = plan(rigScene, { pulse: KEEP })
const pulsePlan = plan(rigScene, { pulse: PULSE })
const keepReport = report(keepPlan)
const pulseReport = report(pulsePlan)
const sceneInfo = pulseReport.sceneSections
// independent expectation: sections keep mode skipped only because every pulse light runs a scene or device effect, with a locked pattern found
const expectedSections = keepReport.sections.filter(s => s.status === 'no_lights' && s.pulsesFound > 0 && /^Every pulse light runs a scene or device effect here/.test(s.reason)).map(s => s.index)
const switchedIndexes = (sceneInfo?.switched ?? []).map(s => s.index)

check('precondition: with "keep scenes" the live-walkthrough rig skips sections only because the strips run scenes (the finding)',
  expectedSections.length >= 5 && keepReport.pulsesKept === 0, `${expectedSections.length} skipped sections, ${keepReport.pulsesKept} pulses`)
check('pulse: the report has sceneSections with the candidates and what switched', !!sceneInfo && sceneInfo.candidates >= sceneInfo.switched.length)
check('pulse: exactly the sections keep mode skipped only because of scenes are switched (none missed, none extra)',
  JSON.stringify([...switchedIndexes].sort((a, b) => a - b)) === JSON.stringify(expectedSections), `${switchedIndexes} vs ${expectedSections}`)
check('pulse: with no budget pressure every candidate section switched', sceneInfo?.candidates === sceneInfo?.switched.length && !pulseReport.baseOverBudget && pulseReport.budgetSteps.length === 0)
check('pulse: pulses now run (keep wrote none on this rig)', pulseReport.pulsesKept > 0 && pulsePlan.effects.some(isFlash) && !keepPlan.effects.some(isFlash))
check('pulse: the summary says how many sections switched from scenes to pulses',
  summarizePulseLock(pulseReport).some(line => line.includes(`Scene sections: ${switchedIndexes.length} sections switched from scenes to pulses`)), summarizePulseLock(pulseReport).join(' || '))
check('keep: the summary says nothing about scene sections', !summarizePulseLock(keepReport).some(line => /scene sections|switched from scenes/i.test(line)))
check('pulse: each switched section is "pulsed" in the report with the switched strips named',
  (sceneInfo?.switched ?? []).every(s => pulseReport.sections[s.index].status === 'pulsed' && pulseReport.sections[s.index].pulsesKept > 0 && s.lights.length > 0 && s.scenesDropped >= s.lights.length
    && pulseReport.sections[s.index].reason.includes('switched from')))
check('pulse: only the three scene strips switch (the LIFX lamp keeps its own effect and the others are not eligible)',
  (sceneInfo?.switched ?? []).every(s => JSON.stringify([...s.lights].sort()) === JSON.stringify(['H6175', 'H6176 2', 'H6176 3'])))
{
  const sceneStrips = SCENE_STRIP_IDS.map(id => rigScene.find(l => l.id === id) as Light)
  const droppedTotal = (sceneInfo?.switched ?? []).reduce((sum, s) => sum + s.scenesDropped, 0)
  const switchedSections = (sceneInfo?.switched ?? []).map(s => sections[s.index])
  // cue level, per switched section and switched strip
  for (const info of sceneInfo?.switched ?? []) {
    const S = sections[info.index]
    for (const strip of sceneStrips) {
      const name = `${strip.name} @ ${S.label} ${S.startTime}`
      const origScene = keepPlan.effects.find(e => e.lightId === strip.id && isScene(e) && inSection(e, S))
      const cues = pulsePlan.effects.filter(e => e.lightId === strip.id)
      const inSec = cues.filter(e => inSection(e, S))
      check(`pulse ${name}: the strip had a scene in this section with keep (the premise)`, !!origScene)
      check(`pulse ${name}: no scene cue remains in the section`, !inSec.some(e => !!e.parameters.nativeEffectName))
      check(`pulse ${name}: the strip's cues here are plain colour cues (the section-start colour, pulses and rests; no scene, music mode or effect)`,
        inSec.length > 0 && inSec.every(e => e.type === 'color' && !!e.parameters.color && !e.parameters.nativeEffectName && !e.parameters.goveeMusicMode && !e.parameters.lifxEffect))
      const flashes = inSec.filter(isFlash)
      check(`pulse ${name}: the strip flashes on every pulse of the section (unison)`, flashes.length === pulseReport.sections[info.index].pulsesKept && flashes.length > 0, `${flashes.length} vs ${pulseReport.sections[info.index].pulsesKept}`)
      const c = origScene?.parameters.color
      check(`pulse ${name}: every flash is in the section colour the scene cue carried (no colour added)`,
        !!c && flashes.every(e => e.parameters.color?.r === c.r && e.parameters.color?.g === c.g && e.parameters.color?.b === c.b))
      const first = [...cues].filter(e => e.startTime >= S.startTime - 1e-6 && e.startTime < S.endTime).sort((a, b) => a.startTime - b.startTime)[0]
      check(`pulse ${name}: the strip's own cue starts the section as a plain colour cue (not left in the scene state)`,
        !!first && first.startTime <= S.startTime + BEAT + 1e-6 && !first.parameters.nativeEffectName && first.type === 'color' && !!first.parameters.color, JSON.stringify(first))
    }
  }
  // the whole scene-cue ledger: dropped exactly in switched sections, kept everywhere else
  const keepScenes = keepPlan.effects.filter(e => isScene(e) && sceneStrips.some(s => s.id === e.lightId))
  const pulseScenes = pulsePlan.effects.filter(e => isScene(e) && sceneStrips.some(s => s.id === e.lightId))
  check('pulse: scene cues dropped equals the report\'s scenesDropped', keepScenes.length - pulseScenes.length === droppedTotal && droppedTotal > 0, `${keepScenes.length} - ${pulseScenes.length} vs ${droppedTotal}`)
  check('pulse: every dropped scene cue lay in a switched section, and every other scene cue is still there unchanged',
    keepScenes.every(e => (switchedSections.some(S => inSection(e, S)) ? !pulseScenes.some(p => keyOf(p) === keyOf(e)) : pulseScenes.some(p => keyOf(p) === keyOf(e)))))
  // every other light is exactly what it was
  const others = lightsInShow.filter(l => !sceneStrips.some(s => s.id === l.id))
  check('pulse: every light that is not a switched strip has exactly the cues it had with keep',
    others.every(l => sameCues(keepPlan.effects.filter(e => e.lightId === l.id), pulsePlan.effects.filter(e => e.lightId === l.id))))
  check('pulse: a switched strip is untouched outside the switched sections',
    sceneStrips.every(s => sameCues(
      keepPlan.effects.filter(e => e.lightId === s.id && !switchedSections.some(S => inSection(e, S))),
      pulsePlan.effects.filter(e => e.lightId === s.id && !switchedSections.some(S => inSection(e, S))))))
  check('pulse: the strip that is switched out of the show has no cue at all', pulsePlan.effects.every(e => e.lightId !== 'h6176'))

  // ---------- export: what is actually sent ----------
  const yaml = exportYaml(rigScene, pulsePlan.effects, DURATION, true)
  const calls = readCalls(yaml)
  for (const info of sceneInfo?.switched ?? []) {
    const S = sections[info.index]
    for (const strip of sceneStrips) {
      const sceneEntity = strip.sceneEntityId as string
      // the WHOLE section including its last 0.35 s: the only scene calls are the strip's scenes that still start inside it (the next section's, by the planner's edge slack)
      const window = calls.filter(c => c.t >= S.startTime - 0.002 && c.t <= S.endTime + 0.002)
      const remaining = pulsePlan.effects.filter(e => e.lightId === strip.id && isScene(e) && e.startTime >= S.startTime - 0.002 && e.startTime <= S.endTime + 0.002).length
      check(`export ${strip.name} @ ${S.startTime}: the calls to the scene entity ${sceneEntity} inside the section (last 0.35 s included) are exactly the scene cues that still start there`,
        window.filter(c => c.entities.includes(sceneEntity)).length === remaining, `${window.filter(c => c.entities.includes(sceneEntity)).length} calls vs ${remaining} cues`)
      const flashCalls = window.filter(c => c.entities.includes(strip.entityId) && c.service === 'light.turn_on' && /rgb_color/.test(c.data))
      check(`export ${strip.name} @ ${S.startTime}: the pulses go to the strip's own local entity (${strip.entityId}) with a colour`,
        flashCalls.length >= pulseReport.sections[info.index].pulsesKept, `${flashCalls.length} calls`)
      check(`export ${strip.name} @ ${S.startTime}: no call in the section sets an effect on the local entity`, !window.some(c => c.entities.includes(strip.entityId) && /effect:/.test(c.data)))
    }
  }

  // ---------- cloud budget: dropping a scene never adds a cloud call ----------
  const kb = breakdownOf(rigScene, keepPlan)
  const pb = breakdownOf(rigScene, pulsePlan)
  console.log(`cloud calls: keep ${kb.cloud} -> pulse ${pb.cloud} (peak per 60 s: ${cloudPeak(kb)} -> ${cloudPeak(pb)}); local fast ${kb.localFast} -> ${pb.localFast}; local slow ${kb.localSlow} -> ${pb.localSlow}; total ${kb.total} -> ${pb.total}`)
  check('cloud: the cloud call count goes down, by exactly the dropped scene calls', pb.cloud < kb.cloud && kb.cloud - pb.cloud === droppedTotal, `${kb.cloud} -> ${pb.cloud}, dropped ${droppedTotal}`)
  check('cloud: no cloud entity gets more calls than with keep, and the busiest 60 s window does not grow',
    Object.entries(pb.cloudByEntity ?? {}).every(([entity, n]) => n <= (kb.cloudByEntity?.[entity] ?? 0)) && cloudPeak(pb) <= cloudPeak(kb))
  check('cloud: the scene entities of the switched strips each lose calls', sceneStrips.every(s => (pb.cloudByEntity?.[s.sceneEntityId as string] ?? 0) < (kb.cloudByEntity?.[s.sceneEntityId as string] ?? 0)))
  check('cloud: the estimate has no cloud or relay warning (10 per minute per device, per-song relay budget)',
    !evaluateCallEstimateWarning({ breakdown: pb, lights: rigScene, duration: DURATION, density: 'normal', paletteLocked: false }).reasons.some(r => /^(cloud|relay) calls/.test(r)))
  check('cloud: relay and cloud-only lamp cue lists did not change', rigScene.filter(l => ['cloud_iot', 'relay_switch'].includes(getTransportType(l))).every(l => sameCues(keepPlan.effects.filter(e => e.lightId === l.id), pulsePlan.effects.filter(e => e.lightId === l.id))))
  const kbTwo = breakdownOf(rigScene, keepPlan, true)
  const pbTwo = breakdownOf(rigScene, pulsePlan, true)
  check('cloud (two-lane export): cloud calls do not increase either', pbTwo.cloud <= kbTwo.cloud && pbTwo.cloud < kbTwo.cloud)

  // ---------- ceilings ----------
  const ceiling = pulseReport.ceiling
  const localCeiling = lockedCueBudget(DURATION, 'normal')
  check('ceiling: the grouped total is under the shared ceiling and the report counts the real export',
    pulseReport.callsGrouped <= ceiling && pulseReport.callsGrouped === estimateServiceCalls(pulsePlan.effects, rigScene, DURATION, undefined, undefined, true) && pulseReport.callsGrouped === pb.total - pb.coordinator,
    `${pulseReport.callsGrouped} / ${ceiling} / export ${pb.total}`)
  check('ceiling: the local calls (fast + slow) are under the per-transport local budget', pb.localFast + pb.localSlow <= localCeiling, `${pb.localFast + pb.localSlow} / ${localCeiling}`)
  check('ceiling: more local calls than keep (the pulses), fewer cloud calls', pb.localFast + pb.localSlow > kb.localFast + kb.localSlow && pb.cloud < kb.cloud)

  // ---------- the rules that already existed, on the pulse output ----------
  const pulseCues = pulsePlan.effects.filter(e => !!e.parameters.pulseLock)
  const eligible = new Set(lightsInShow.filter(l => pulseEligibility(l).eligible).map(l => l.id))
  check('rules: only eligible, in-show lights have pulse cues (plugs, cloud-only lamps and the light switched out never pulse)', pulseCues.length > 0 && pulseCues.every(e => eligible.has(e.lightId)))
  check('rules: plugs and cloud-only lamps have no pulse cue', rigScene.filter(l => ['switch-1', 'switch-2', 'porch-bulb', 'accent-a', 'accent-b'].includes(l.id)).every(l => !pulsePlan.effects.some(e => e.lightId === l.id && e.parameters.pulseLock)))
  const byLight = new Map<string, Effect[]>()
  for (const e of pulsePlan.effects) byLight.set(e.lightId, [...(byLight.get(e.lightId) ?? []), e])
  check('rules: no light has overlapping cues (each strip is cut into pieces around its flashes)',
    [...byLight.values()].every(list => { const s = [...list].sort((a, b) => a.startTime - b.startTime); return s.every((e, i) => i === 0 || e.startTime >= s[i - 1].endTime - 1e-3) }))
  check('rules: slow-class flashes are at least 1.5 s apart (LIFX spacing)',
    lightsInShow.filter(l => getLatencyClass(l) === 'slow').every(l => { const t = (byLight.get(l.id) ?? []).filter(isFlash).map(e => e.startTime).sort((a, b) => a - b); return t.every((x, i) => i === 0 || x - t[i - 1] >= SLOW_LIGHT_MIN_PULSE_SPACING - 1e-6) }))
  check('rules: pulses are at least 0.15 s apart on a strip and at most 4 in any second',
    sceneStrips.every(s => { const t = [...new Set((byLight.get(s.id) ?? []).filter(isFlash).map(e => e.startTime))].sort((a, b) => a - b); return t.every((x, i) => i === 0 || x - t[i - 1] >= 0.15 - 1e-6) && t.every(x => t.filter(y => y >= x && y < x + 1).length <= 4) }))

  // ---------- determinism ----------
  check('deterministic: the same input gives the same plan', hashOf(plan(rigScene, { pulse: PULSE })) === hashOf(pulsePlan))
}

// ===========================================================================================================
// 4. a section is switched only when it would be skipped ONLY because of scenes
// ===========================================================================================================
{
  const mixedRig = buildRig({ whiteStrip: true })
  const mixedKeep = plan(mixedRig, { pulse: KEEP })
  const mixedPulse = plan(mixedRig, { pulse: PULSE })
  const rows = report(mixedKeep).sections
  const pulsedWithKeep = rows.filter(r => r.status === 'pulsed' && r.lights >= 1).map(r => r.index)
  const skipped = rows.filter(r => r.status === 'no_lights' && r.pulsesFound > 0).map(r => r.index)
  const strips = SCENE_STRIP_IDS as readonly string[]
  const info = report(mixedPulse).sceneSections
  check('mixed: with a local white strip some sections already pulse with keep while the strips run scenes there (the premise)',
    pulsedWithKeep.length > 0 && pulsedWithKeep.some(i => mixedKeep.effects.some(e => isScene(e) && strips.includes(e.lightId) && inSection(e, sections[i]))))
  check('mixed: only the sections keep mode skipped are candidates; a section that already pulses on another light is not switched',
    JSON.stringify((info?.switched ?? []).map(s => s.index).sort((a, b) => a - b)) === JSON.stringify(skipped) && (info?.switched ?? []).every(s => !pulsedWithKeep.includes(s.index)), `${info?.switched.map(s => s.index)} vs ${skipped}`)
  check('mixed: in a section that already pulses on another light, the strips keep every scene cue and every other cue',
    pulsedWithKeep.every(i => sameCues(mixedKeep.effects.filter(e => inSection(e, sections[i])), mixedPulse.effects.filter(e => inSection(e, sections[i])))))
  check('mixed: the summary reports how many sections switched', summarizePulseLock(report(mixedPulse)).some(l => l.includes(`Scene sections: ${skipped.length} section${skipped.length === 1 ? '' : 's'} switched from scenes to pulses`)))
  // with no scene at all (premade off) the white strip changes nothing either
  check('mixed: without premade scenes the plan is bit-identical to keep', hashOf(plan(mixedRig, { pulse: PULSE, premade: false })) === hashOf(plan(mixedRig, { pulse: KEEP, premade: false })))
}
{
  // a music mode is not a scene: it is never dropped, and a section whose strips run one is not switched
  const musicRig = buildRig({ music: true })
  const mk = plan(musicRig, { pulse: KEEP })
  const mp = plan(musicRig, { pulse: PULSE })
  const musicCues = (r: ReturnType<typeof plan>) => r.effects.filter(e => !!e.parameters.goveeMusicMode)
  check('music mode: the strips run music modes in some sections (the premise)', musicCues(mk).length > 0)
  check('music mode: every music-mode cue is still there unchanged in pulse mode', sameCues(musicCues(mk), musicCues(mp)))
  const info = report(mp).sceneSections
  check('music mode: scenes still switch where the strips run only scenes', (info?.switched.length ?? 0) > 0)
  check('music mode: a section where a strip runs a music mode is not switched and still says why',
    report(mp).sections.some(s => s.status === 'no_lights' && /^Every pulse light runs a scene or device effect here/.test(s.reason))
    && (info?.switched ?? []).every(s => !mp.effects.some(e => !!e.parameters.goveeMusicMode && e.startTime >= sections[s.index].startTime + 0.35 && e.startTime < sections[s.index].endTime - 0.35)))
}
{
  // scenes that go to the strip's own local entity (no scene entity) switch as well, and the pulses stay on the same entity
  const localRig = buildRig({ cloudScenes: false })
  const lk = plan(localRig, { pulse: KEEP })
  const lp = plan(localRig, { pulse: PULSE })
  check('local scenes: strips with no scene entity (scenes on the local entity) switch too', (report(lp).sceneSections?.switched.length ?? 0) > 0 && report(lp).pulsesKept > report(lk).pulsesKept)
  check('local scenes: no scene cue remains in a switched section', (report(lp).sceneSections?.switched ?? []).every(s => !lp.effects.some(e => isScene(e) && ['h6176-2', 'h6176-3', 'h6175'].includes(e.lightId) && inSection(e, sections[s.index]))))
}

// ===========================================================================================================
// 5. variations, densities, routing, and the tight budget
// ===========================================================================================================
for (const variation of [1, 2, 3]) for (const density of DENSITIES) for (const premade of [true, false]) {
  const k = plan(rigScene, { pulse: KEEP, variation, density, premade })
  const p = plan(rigScene, { pulse: PULSE, variation, density, premade })
  const label = `v${variation} ${density} ${premade ? 'premade' : 'plain'}`
  const kb = breakdownOf(rigScene, k)
  const pb = breakdownOf(rigScene, p)
  const rp = report(p)
  check(`sweep ${label}: pulse never has fewer pulses than keep`, rp.pulsesKept >= report(k).pulsesKept)
  check(`sweep ${label}: cloud calls (and the busiest 60 s) do not increase`, pb.cloud <= kb.cloud && cloudPeak(pb) <= cloudPeak(kb) && cloudPeak(pb) <= 10)
  check(`sweep ${label}: the shared ceiling holds on the real export`, rp.callsGrouped <= rp.ceiling && rp.callsGrouped === pb.total - pb.coordinator, `${rp.callsGrouped}/${rp.ceiling}`)
  check(`sweep ${label}: the local calls are under the local budget`, pb.localFast + pb.localSlow <= lockedCueBudget(DURATION, density))
  check(`sweep ${label}: scenes dropped match the report`, k.effects.filter(isScene).length - p.effects.filter(isScene).length === (rp.sceneSections?.switched ?? []).reduce((n, s) => n + s.scenesDropped, 0))
  check(`sweep ${label}: every strip reported as switched really flashes in its section (a strip with no flash keeps its scene)`,
    (rp.sceneSections?.switched ?? []).every(s => s.lights.every(name => {
      const strip = rigScene.find(l => l.name === name) as Light
      return p.effects.some(e => e.lightId === strip.id && isFlash(e) && e.startTime >= sections[s.index].startTime - 1e-6 && e.startTime < sections[s.index].endTime - 1e-6)
    })))
  check(`sweep ${label}: no scene cue in a switched section, other lights untouched`,
    (rp.sceneSections?.switched ?? []).every(s => !p.effects.some(e => isScene(e) && ['h6176-2', 'h6176-3', 'h6175'].includes(e.lightId) && inSection(e, sections[s.index])))
    && showLights(rigScene).filter(l => !['h6176-2', 'h6176-3', 'h6175'].includes(l.id)).every(l => sameCues(k.effects.filter(e => e.lightId === l.id), p.effects.filter(e => e.lightId === l.id))))
  if (premade) check(`sweep ${label}: scenes switch on this rig`, (rp.sceneSections?.switched.length ?? 0) > 0)
  else check(`sweep ${label}: no scene runs here, so pulse is bit-identical to keep`, hashOf(p) === hashOf(k) && (rp.sceneSections?.switched.length ?? -1) === 0)
}
{
  // per-band routing keeps working: a routed strip follows its own band's pulse in a switched section
  const bandsKept = plan(rigScene, { pulse: settingsOf({ sceneSections: 'pulse', band: 'bass' }) })
  const routed = plan(rigScene, { pulse: settingsOf({ sceneSections: 'pulse', bandRouting: 'auto' }) })
  const rr = report(routed)
  check('routing: with band routing the scene sections still switch and the strips are routed', (rr.sceneSections?.switched.length ?? 0) > 0 && (rr.bandRoutes?.length ?? 0) > 0)
  const strips = SCENE_STRIP_IDS.map(id => rigScene.find(l => l.id === id) as Light)
  const flashTimes = (r: ReturnType<typeof plan>, id: string, S: ShowSection) =>
    JSON.stringify([...new Set(r.effects.filter(e => e.lightId === id && isFlash(e) && e.startTime >= S.startTime && e.startTime < S.endTime).map(e => e.startTime))].sort((a, b) => a - b))
  const bassRoutes = (rr.bandRoutes ?? []).filter(b => b.band === 'bass').map(b => b.lightId)
  check('routing: auto routes the strips to the bass', strips.every(s => bassRoutes.includes(s.id)))
  check('routing: a routed strip in a switched section flashes on exactly the pulses of its band (the same as following that band globally)',
    (rr.sceneSections?.switched ?? []).every(s => strips.every(strip => flashTimes(routed, strip.id, sections[s.index]) === flashTimes(bandsKept, strip.id, sections[s.index]) && flashTimes(routed, strip.id, sections[s.index]) !== '[]')))
  check('routing: the ceiling holds with routing and scene sections together', rr.callsGrouped <= rr.ceiling)
  check('routing: routing alone (keep) still skips the scene sections as before', report(plan(rigScene, { pulse: settingsOf({ bandRouting: 'auto' }) })).pulsesKept === 0)
}
{
  // a tight budget: the ladder must drop section groups. A section whose pulses are dropped keeps its scenes, and the final show fits.
  const spaced = plan(rigScene, { pulse: undefined, base: true }).effects
  const lights = showLights(rigScene)
  const REAL = (effects: Effect[]) => estimateServiceCalls(effects, rigScene, DURATION, undefined, undefined, true)
  for (const squeeze of [3, 4, 5]) {
    const count = (effects: Effect[]) => squeeze * REAL(effects)
    const run = (settings: PulseLockSettings) => applyPulseLock({ effects: spaced, lights, allLights: rigScene, sections, timeline, onsets, bpm: BPM, duration: DURATION, density: 'normal', settings, variation: 1, newId: (() => { let n = 0; return () => `tight_${squeeze}_${++n}` })(), countCalls: count })
    const k = run(KEEP)
    const p = run(PULSE)
    const info = p.report.sceneSections
    const dropped = info ? info.candidates - info.switched.length : -1
    const strips = SCENE_STRIP_IDS as readonly string[]
    check(`tight x${squeeze}: the final show fits the ceiling (counted ${squeeze}x)`, p.report.callsGrouped <= p.report.ceiling, `${p.report.callsGrouped}/${p.report.ceiling}`)
    check(`tight x${squeeze}: the budget really binds (the ladder dropped something) and some sections still switched`, p.report.budgetSteps.length > 0 || dropped > 0, p.report.budgetSteps.join(';'))
    const droppedSections = p.report.sections.filter(r => r.status === 'dropped_budget' || (r.status === 'no_lights' && r.pulsesFound > 0))
    const keptScenes = p.effects.filter(e => isScene(e) && strips.includes(e.lightId))
    const switchedS = (info?.switched ?? []).map(s => sections[s.index])
    check(`tight x${squeeze}: every scene cue outside a switched section is still there (a section that lost its pulses kept its scenes)`,
      spaced.filter(e => isScene(e) && strips.includes(e.lightId) && !switchedS.some(S => inSection(e, S))).every(e => keptScenes.some(k2 => keyOf(k2) === keyOf(e))),
      `${droppedSections.length} sections without pulses`)
    check(`tight x${squeeze}: a candidate section whose pulses were dropped says its scenes were kept`,
      p.report.sections.filter(r => r.status === 'dropped_budget').every(r => /Its strip scenes were kept/.test(r.reason) || !expectedSections.includes(r.index)))
    check(`tight x${squeeze}: switched sections each still have pulses, and no scene cue`, (info?.switched ?? []).every(s => p.report.sections[s.index].pulsesKept > 0 && !p.effects.some(e => isScene(e) && strips.includes(e.lightId) && inSection(e, sections[s.index]))))
    check(`tight x${squeeze}: the real (uncounted) export is under the ceiling too, and cloud calls never exceed the unpulsed show's`,
      REAL(p.effects) <= p.report.ceiling && breakdownOf(rigScene, { effects: p.effects, pulse: p.report } as ReturnType<typeof plan>).cloud <= breakdownOf(rigScene, { effects: spaced, pulse: null } as unknown as ReturnType<typeof plan>).cloud)
    check(`tight x${squeeze}: keep under the same pressure is unchanged by the setting's existence (no sceneSections in the report)`, !('sceneSections' in k.report))
  }
}

{
  // a scene cue too short to hold a pulse (< 0.5 s of plain colour) is never swapped: the strip would lose its scene and gain nothing
  const spaced = plan(rigScene, { pulse: undefined, base: true }).effects
  const strips = SCENE_STRIP_IDS as readonly string[]
  const S = sections[expectedSections[0]]
  const shortened = spaced.map(e => (isScene(e) && strips.includes(e.lightId) && inSection(e, S) ? { ...e, endTime: Math.max(e.startTime, S.startTime) + 0.4 } : e))
  let n = 0
  const r = applyPulseLock({ effects: shortened, lights: showLights(rigScene), allLights: rigScene, sections, timeline, onsets, bpm: BPM, duration: DURATION, density: 'normal', settings: PULSE, variation: 1, newId: () => `short_${++n}` })
  const info = r.report.sceneSections
  check('short scene: a scene cue too short to pulse is not swapped (the section is not switched)', !(info?.switched ?? []).some(s => s.index === expectedSections[0]) && r.report.sections[expectedSections[0]].status === 'no_lights')
  check('short scene: its scene cues are all still there', shortened.filter(e => isScene(e) && strips.includes(e.lightId) && inSection(e, S)).every(e => r.effects.some(p => keyOf(p) === keyOf(e))))
  check('short scene: other sections still switch', (info?.switched.length ?? 0) === expectedSections.length - 1)
}

// ===========================================================================================================
// 6. the score
// ===========================================================================================================
let carolSongRef: Song | undefined
interface ScoreRow { name: string; before: ReturnType<typeof scoreShowSync>; after: ReturnType<typeof scoreShowSync>; sw: number }
const scoreOf = (song: Song, rig: Light[], effects: Effect[]) =>
  scoreShowSync({ cues: cuesInShow(effects, rig), lights: rig, onsets: song.onsets, beats: beatTimesFromTimeline(song.timeline), duration: song.duration, sections: song.sections, options: { toleranceSec: 0.06 } })
const rows: ScoreRow[] = []
const scoreRow = (name: string, song: Song, rig: Light[], opts: PlanOpts = {}): ScoreRow => {
  const k = planOn(song, rig, { ...opts, pulse: KEEP })
  const p = planOn(song, rig, { ...opts, pulse: PULSE })
  const row = { name, before: scoreOf(song, rig, k.effects), after: scoreOf(song, rig, p.effects), sw: p.pulse?.sceneSections?.switched.length ?? 0 }
  rows.push(row)
  return row
}
const fmt = (s: ReturnType<typeof scoreShowSync>) => `reactivity ${s.reactivity}, hit rate ${(s.hit.rate * 100).toFixed(1)}% (baseline ${(s.hit.baseline * 100).toFixed(1)}%, lift +${(s.hit.lift * 100).toFixed(1)} pp), dead air ${s.gaps.darkGapPct.toFixed(1)}%`
{
  const r = scoreRow('synthetic Carol-like, scene strips, premade', synthetic, rigScene)
  check('score (synthetic): the hit rate goes up', r.after.hit.rate > r.before.hit.rate, `${r.before.hit.rate} -> ${r.after.hit.rate}`)
  check('score (synthetic): the lift over chance goes up', r.after.hit.lift > r.before.hit.lift)
  check('score (synthetic): the reactivity goes up', r.after.reactivity > r.before.reactivity, `${r.before.reactivity} -> ${r.after.reactivity}`)
  check('score (synthetic): the score is a valid 0-100 number after the change', Number.isFinite(r.after.reactivity) && r.after.reactivity >= 0 && r.after.reactivity <= 100)
  const same = scoreRow('synthetic, no scenes (plain), pulse vs keep', synthetic, rigScene, { premade: false })
  check('score (synthetic): where no scene runs the score is unchanged', same.after.reactivity === same.before.reactivity && same.after.hit.rate === same.before.hit.rate)
}
const carolFile = [process.env.PULSE_ANALYSIS, 'C:\\Windows\\Temp\\pulselock-s4\\s3-carol.json'].filter(Boolean).find(f => fs.existsSync(f as string)) as string | undefined
if (carolFile) {
  const analysis = JSON.parse(fs.readFileSync(carolFile, 'utf8'))
  const detected = ((analysis.sections ?? []) as Array<{ startTime: number; endTime: number; sectionType: string }>)
    .filter(s => s.endTime > s.startTime).sort((a, b) => a.startTime - b.startTime).map(s => ({ startTime: s.startTime, endTime: s.endTime, sectionType: s.sectionType }))
  const carolSections = sectionsAreUsable(detected, analysis.duration)
    ? labelSections(analysis.timeline, splitSectionsByPhrase(detected, analysis.timeline, analysis.bpm, analysis.duration))
    : labelSections(analysis.timeline, splitSectionsByPhrase(deriveSections(analysis.timeline, analysis.duration), analysis.timeline, analysis.bpm, analysis.duration))
  const carol: Song = { timeline: analysis.timeline, sections: carolSections, bpm: analysis.bpm, duration: analysis.duration, onsets: analysis.onsets }
  carolSongRef = carol
  const FROZEN = FROZEN_CAROL
  for (const music of [false, true]) for (const variation of [1, 2, 3]) for (const premade of [true, false]) {
    const key = `carol-${music ? 'music' : 'scene'}|v${variation}|normal|all|${premade ? 'premade' : 'plain'}`
    const h = computeTimelineHash(planOn(carol, buildRig({ music }), { variation, premade, pulse: KEEP }).effects)
    check(`Carol keep ${key}: the plan equals the frozen pre-setting hash`, h === FROZEN[key], `${h} vs ${FROZEN[key]}`)
  }
  for (const music of [false, true]) {
    const rig = buildRig({ music })
    const r = scoreRow(`Carol (${music ? 'strips also have a music mode' : 'scene strips'}), Scene Choreography, premade, Normal, all sections`, carol, rig)
    const kp = planOn(carol, rig, { pulse: KEEP })
    const pp = planOn(carol, rig, { pulse: PULSE })
    const kb = breakdownOf(rig, kp)
    const pb = breakdownOf(rig, pp)
    check(`Carol ${music ? 'music ' : ''}score: hit rate, lift and reactivity improve`, r.after.hit.rate > r.before.hit.rate && r.after.hit.lift > r.before.hit.lift && r.after.reactivity > r.before.reactivity,
      `${fmt(r.before)} -> ${fmt(r.after)}`)
    check(`Carol ${music ? 'music ' : ''}: cloud calls do not increase, the ceiling holds`, pb.cloud <= kb.cloud && pp.pulse!.callsGrouped <= pp.pulse!.ceiling && cloudPeak(pb) <= cloudPeak(kb), `cloud ${kb.cloud} -> ${pb.cloud}`)
    console.log(`Carol ${music ? 'music' : 'scene'} rig: keep ${kp.pulse!.callsGrouped} grouped calls (local fast ${kb.localFast}, slow ${kb.localSlow}, cloud ${kb.cloud}) -> pulse ${pp.pulse!.callsGrouped}/${pp.pulse!.ceiling} (local fast ${pb.localFast}, slow ${pb.localSlow}, cloud ${pb.cloud}); ${pp.pulse!.sceneSections?.switched.length}/${pp.pulse!.sceneSections?.candidates} sections, ${pp.pulse!.sceneSections?.switched.reduce((n, s) => n + s.scenesDropped, 0)} scenes dropped, ${pp.pulse!.pulsesKept} pulses, ${pp.pulse!.flashCues} flash cues, cloud peak/60 s ${cloudPeak(kb)} -> ${cloudPeak(pb)}`)
    {
      // the busiest second of the exported show (all calls, grouped as the exporter sends them): the LAN burst the user should approve before a live run
      const ts = readCalls(exportYaml(rig, pp.effects, carol.duration, true)).filter(c => c.t > -PHASE / 2 && c.t < PHASE / 2).map(c => c.t).sort((a, b) => a - b)
      let peak = 0
      for (let i = 0, j = 0; i < ts.length; i++) { while (ts[i] - ts[j] >= 1) j++; peak = Math.max(peak, i - j + 1) }
      console.log(`Carol ${music ? 'music' : 'scene'} rig, pulse mode, exported YAML: ${ts.length} timed service calls, busiest 1 s window ${peak} calls`)
    }
    check(`Carol ${music ? 'music ' : ''}: other lights are unchanged`, showLights(rig).filter(l => !['h6176-2', 'h6176-3', 'h6175'].includes(l.id)).every(l => sameCues(kp.effects.filter(e => e.lightId === l.id), pp.effects.filter(e => e.lightId === l.id))))
  }
} else console.log('Carol fixture not present on disk; synthetic checks only')

// ===========================================================================================================
// 7. review fixes: edge slack and neighbour cues, strips that get no flash, scopes, two-lane export
// ===========================================================================================================
const stripIds = SCENE_STRIP_IDS as readonly string[]
const isHardware = (e: Effect) => !!e.parameters.nativeEffectName || !!e.parameters.goveeMusicMode
/** Cues of one light that start before an earlier cue has ended (the same light's timeline must not overlap). */
const overlapsOf = (effects: readonly Effect[], lightId: string): number => {
  let n = 0
  let maxEnd = Number.NEGATIVE_INFINITY
  for (const e of effects.filter(x => x.lightId === lightId).sort((a, b) => a.startTime - b.startTime)) {
    if (e.startTime < maxEnd - 1e-3) n++
    maxEnd = Math.max(maxEnd, e.endTime)
  }
  return n
}
/**
 * The planner puts a strip's cues on its own beat grid, not exactly on the section edges. Move every boundary between two
 * touching strip cues that lies at a section start to `section start + delta`: with delta -0.2 a section's cue is
 * [S.start - 0.2, S.end - 0.2] (the next section's cue starts at S.end - 0.2, brushing the end of S's window); with +0.2 it
 * is [S.start + 0.2, S.end + 0.2]. The cues still tile (no overlap).
 */
const shiftBoundaries = (effects: readonly Effect[], song: Song, delta: number): Effect[] => {
  const out = effects.map(e => ({ ...e, parameters: { ...e.parameters } }))
  for (const id of stripIds) {
    const list = out.filter(e => e.lightId === id).sort((a, b) => a.startTime - b.startTime)
    for (let i = 0; i + 1 < list.length; i++) {
      const a = list[i]
      const c = list[i + 1]
      if (Math.abs(a.endTime - c.startTime) > 1e-3) continue
      const edge = song.sections.find(s => s.startTime > 0 && Math.abs(s.startTime - c.startTime) < 0.4)
      if (!edge) continue
      const t = Math.round((edge.startTime + delta) * 1000) / 1000
      if (t <= a.startTime + 0.05 || t >= c.endTime - 0.05) continue
      a.endTime = t
      c.startTime = t
    }
  }
  return out
}
const baseOf = (song: Song, rig: Light[], variation = 1) => planOn(song, rig, { pulse: undefined, base: true, variation }).effects
const runPass = (song: Song, rig: Light[], effects: Effect[], settings: PulseLockSettings, variation = 1, extra: { countCalls?: (e: Effect[]) => number; density?: Density } = {}) => {
  let n = 0
  return applyPulseLock({
    effects, lights: showLights(rig), allLights: rig, sections: song.sections, timeline: song.timeline, onsets: song.onsets, bpm: song.bpm,
    duration: song.duration, density: extra.density ?? 'normal', settings, variation, newId: () => `rev_${++n}`, ...(extra.countCalls ? { countCalls: extra.countCalls } : {}),
  })
}

{
  // plainColorFromScene on its own: clamps to the section and the neighbours, and gives up (null) when nothing is left
  const section = { startTime: 20, endTime: 40 }
  const scene = (startTime: number, endTime: number): Effect => ({
    id: 'u1', lightId: 'strip', startTime, endTime, type: 'color' as Effect['type'],
    parameters: { color: { r: 10, g: 20, b: 30 }, brightness: 80, nativeEffectName: 'Twinkle' },
  })
  const plain = plainColorFromScene(scene(19.8, 40.2), section)
  check('plainColorFromScene: start clamped up to the section start, end clamped down to the section end', plain?.startTime === 20 && plain?.endTime === 40)
  check('plainColorFromScene: the scene name is gone and the colour, brightness and id are kept', !!plain && !('nativeEffectName' in plain.parameters) && plain.parameters.color?.g === 20 && plain.parameters.brightness === 80 && plain.id === 'u1')
  const brushed = plainColorFromScene(scene(19.8, 40.2), section, { after: 20.1, before: 39.8 })
  check('plainColorFromScene: start after the previous hardware cue, end at the next hardware cue\'s start', brushed?.startTime === 20.1 && brushed?.endTime === 39.8)
  check('plainColorFromScene: a cue inside the section is unchanged in time', (() => { const e = plainColorFromScene(scene(22, 30), section); return e?.startTime === 22 && e?.endTime === 30 })())
  check('plainColorFromScene: nothing left (neighbour starts before the cue, or the cue is outside the section) gives null, not an empty or reversed cue',
    plainColorFromScene(scene(30, 40), section, { before: 30 }) === null && plainColorFromScene(scene(30, 40), section, { before: 29 }) === null
    && plainColorFromScene(scene(41, 45), section) === null && plainColorFromScene(scene(10, 19.9), section) === null && plainColorFromScene(scene(25, 30), section, { after: 31 }) === null)
  check('plainColorFromScene: the input cue is not modified', (() => { const e = scene(19.8, 40.2); plainColorFromScene(e, section, { after: 21 }); return e.startTime === 19.8 && e.endTime === 40.2 && e.parameters.nativeEffectName === 'Twinkle' })())
  const droppable = (p: Effect['parameters']) => isDroppableSceneCue({ ...scene(20, 30), parameters: { color: { r: 1, g: 2, b: 3 }, nativeEffectName: 'Twinkle', ...p } })
  check('isDroppableSceneCue: a plain strip scene is droppable', droppable({}))
  check('isDroppableSceneCue: any effect theme, music mode, LIFX effect, segment pattern, pulse or beat blink makes it not droppable (the same set as isPlainColorCue)',
    ['rainbow', 'colorloop', 'strobe', 'scroll', 'none'].every(t => !droppable({ effectTheme: t as never })) && !droppable({ goveeMusicMode: 'Rhythm' }) && !droppable({ lifxEffect: 'pulse' as never })
    && !droppable({ segmentPattern: 'alternate' as never }) && !droppable({ pulseLock: true }) && !droppable({ beatBlinkEnabled: true }) && !droppable({ noteChase: true as never }))
}

let tieCount = 0
const edgeSongs: Array<[string, Song]> = [['synthetic', synthetic], ...(carolSongRef ? [['Carol', carolSongRef] as [string, Song]] : [])]
for (const [songName, song] of edgeSongs) for (const music of [false, true]) for (const delta of [-0.2, 0.2]) for (const variation of [1, 3]) for (const scope of ['all', 'peaks'] as const) {
  const rig = buildRig({ music })
  const label = `edge ${songName}${music ? ' music' : ''} d${delta > 0 ? '+' : ''}${delta} v${variation} ${scope}`
  const base = shiftBoundaries(baseOf(song, rig, variation), song, delta)
  const k = runPass(song, rig, base, settingsOf({ scope }), variation)
  const p = runPass(song, rig, base, settingsOf({ scope, sceneSections: 'pulse' }), variation)
  const info = p.report.sceneSections
  const switchedSections = (info?.switched ?? []).map(s => song.sections[s.index])
  check(`${label}: the premise holds: the shifted base has no overlapping strip cues`, stripIds.every(id => overlapsOf(base, id) === 0), stripIds.map(id => overlapsOf(base, id)).join())
  check(`${label}: keep is unchanged by the shift (no pulse, no scene sections report)`, !('sceneSections' in k.report) && k.effects.filter(isScene).length === base.filter(isScene).length)
  check(`${label}: sections switch`, (info?.switched.length ?? 0) > 0, JSON.stringify(info))
  check(`${label}: no strip has overlapping cues after the pass (a pulse never runs into a neighbour's scene)`, stripIds.every(id => overlapsOf(p.effects, id) === 0), stripIds.map(id => overlapsOf(p.effects, id)).join())
  const baseHw = base.filter(e => stripIds.includes(e.lightId) && isHardware(e))
  const pulseHw = p.effects.filter(e => stripIds.includes(e.lightId) && isHardware(e))
  const baseHwKeys = new Set(baseHw.map(keyOf))
  const pulseHwKeys = pulseHw.map(keyOf)
  check(`${label}: no hardware (scene or music mode) cue is duplicated`, new Set(pulseHwKeys).size === pulseHwKeys.length)
  check(`${label}: every hardware cue left is a cue of the base, byte for byte (none is split, trimmed or moved)`, pulseHwKeys.every(key => baseHwKeys.has(key)))
  check(`${label}: the hardware cues that are gone are the swapped scenes (and only those), counted as the report says`,
    baseHw.filter(b => !pulseHwKeys.includes(keyOf(b))).every(b => isScene(b) && switchedSections.some(S => inSection(b, S))) && baseHw.length - pulseHw.length === (info?.switched ?? []).reduce((n, s) => n + s.scenesDropped, 0))
  check(`${label}: no plain, pulse or rest cue overlaps a neighbour's scene or music mode`,
    stripIds.every(id => p.effects.filter(e => e.lightId === id && !isHardware(e)).every(e => !pulseHw.some(h => h.lightId === id && Math.min(e.endTime, h.endTime) - Math.max(e.startTime, h.startTime) > 1e-3))))
  check(`${label}: the strips' swapped cues stay inside their own section`,
    (info?.switched ?? []).every(s => stripIds.every(id => p.effects.filter(e => e.lightId === id && !isHardware(e) && inSection(e, song.sections[s.index])).every(e => e.startTime >= song.sections[s.index].startTime - 1e-6 && e.endTime <= song.sections[s.index].endTime + 1e-6))))
  check(`${label}: other lights are exactly as with keep`, showLights(rig).filter(l => !stripIds.includes(l.id)).every(l => sameCues(k.effects.filter(e => e.lightId === l.id), p.effects.filter(e => e.lightId === l.id))))

  // the export: what the lights actually receive
  const calls = readCalls(exportYaml(rig, p.effects, song.duration, true))
  const inRun = (c: Call) => c.t > -PHASE / 2 && c.t < PHASE / 2
  for (const id of stripIds) {
    const strip = rig.find(l => l.id === id) as Light
    const hw = pulseHw.filter(h => h.lightId === id)
    const stripCalls = calls.filter(c => inRun(c) && c.entities.includes(strip.entityId))
    check(`${label} ${strip.name}: no colour call runs inside a scene or music-mode cue (it would cancel it)`,
      !stripCalls.some(c => /rgb_color/.test(c.data) && hw.some(h => c.t > h.startTime + 0.002 && c.t < h.endTime - 0.002)))
    const sceneCalls = calls.filter(c => inRun(c) && c.service === 'light.turn_on' && c.entities.includes(strip.sceneEntityId as string))
    check(`${label} ${strip.name}: exactly one scene call per scene cue that is left (no duplicate)`, sceneCalls.length === hw.filter(h => !!h.parameters.nativeEffectName).length, `${sceneCalls.length} calls vs ${hw.filter(h => !!h.parameters.nativeEffectName).length} cues`)
    // at one timestamp the neighbour's scene call is sent last: a local colour call of the same instant must come first
    const order = new Map(calls.map((c, i) => [c, i] as const))
    const ties = sceneCalls.flatMap(sc => stripCalls.filter(c => Math.abs(c.t - sc.t) < 0.0005).map(c => [c, sc] as const))
    tieCount += ties.length
    check(`${label} ${strip.name}: at equal timestamps the scene call is ordered after the strip's own colour call`, ties.every(([local, scene]) => (order.get(scene) as number) > (order.get(local) as number)))
  }
}
console.log(`edge-slack checks: ${edgeSongs.length} song(s) x 2 rigs x 2 shifts x 2 variations x 2 scopes; same-timestamp scene/colour call pairs found: ${tieCount}`)

{
  // IMPORTANT 8: a strip whose own cue holds no pulse keeps its scene (chase: each strip flashes on every 3rd pulse)
  const rig = buildRig()
  const song = synthetic
  const variation = 3
  const base0 = baseOf(song, rig, variation)
  const first = runPass(song, rig, base0, PULSE, variation)
  const S0 = song.sections[(first.report.sceneSections?.switched ?? [])[0].index]
  const turn = (id: string) => first.effects.filter(e => e.lightId === id && isFlash(e) && inSection(e, S0)).map(e => e.startTime).sort((a, b) => a - b)
  const shorten = (effects: Effect[], ids: readonly string[]): Effect[] =>
    effects.map(e => {
      if (!(ids.includes(e.lightId) && isScene(e) && inSection(e, S0))) return e
      const start = turn(e.lightId)[0] + 0.15 // just after its own flash; its next turn is ~1.2 s later
      return { ...e, startTime: start, endTime: start + 0.6 }
    })
  const one = shorten(base0, [stripIds[0]])
  const r1 = runPass(song, rig, one, PULSE, variation)
  const i1 = r1.report.sceneSections
  const sw1 = (i1?.switched ?? []).find(s => s.index === first.report.sceneSections!.switched[0].index)
  const shortScene = one.filter(e => e.lightId === stripIds[0] && isScene(e) && inSection(e, S0))
  check('no flash: the premise: the strip chosen for the test would have switched, and its cue is shorter than a pulse period', shortScene.length === 1 && turn(stripIds[0]).length > 1 && (turn(stripIds[0])[1] - turn(stripIds[0])[0]) > 0.9)
  check('no flash: the strip that got no flash keeps its scene cue, byte for byte', shortScene.every(e => r1.effects.some(x => keyOf(x) === keyOf(e))))
  check('no flash: it has no flash in the section and no plain cue standing in for the scene', !r1.effects.some(e => e.lightId === stripIds[0] && inSection(e, S0) && (isFlash(e) || !isScene(e))))
  check('no flash: the other strips still switch and flash in that section', !!sw1 && !sw1.lights.includes(rig.find(l => l.id === stripIds[0])!.name) && sw1.lights.length === 2
    && stripIds.slice(1).every(id => r1.effects.some(e => e.lightId === id && isFlash(e) && inSection(e, S0))))
  check('no flash: the report counts only the real switches (scenes dropped = scene cues really gone)',
    base0.filter(isScene).length - one.filter(() => false).length >= 0 && one.filter(isScene).length - r1.effects.filter(isScene).length === (i1?.switched ?? []).reduce((n, s) => n + s.scenesDropped, 0))
  const row1 = r1.report.sections[first.report.sceneSections!.switched[0].index]
  check('no flash: the section row says which strip kept its scene', /kept its scene/.test(row1.reason) && row1.status === 'pulsed' && row1.lights === 2, row1.reason)
  const all = shorten(base0, stripIds)
  const r3 = runPass(song, rig, all, PULSE, variation)
  const row3 = r3.report.sections[first.report.sceneSections!.switched[0].index]
  check('no flash (all strips): when no strip gets a flash the section is skipped as before and every scene is kept',
    stripIds.every(id => all.filter(e => e.lightId === id && isScene(e) && inSection(e, S0)).every(e => r3.effects.some(x => keyOf(x) === keyOf(e))))
    && !r3.effects.some(e => stripIds.includes(e.lightId) && isFlash(e) && inSection(e, S0)) && row3.status === 'no_lights' && row3.lights === 0 && row3.pulsesKept === 0 && /Its strip scenes were kept/.test(row3.reason), `${row3.status} ${row3.reason}`)
  check('no flash (all strips): the report does not list the section as switched, and it is a candidate that did not switch',
    !(r3.report.sceneSections?.switched ?? []).some(s => s.index === row3.index) && (r3.report.sceneSections?.candidates ?? 0) > (r3.report.sceneSections?.switched.length ?? 0)
    && summarizePulseLock(r3.report).some(l => /could have switched but did not/.test(l)))
  check('no flash: variation 1 (unison) never reverts: every strip flashes on every pulse', (() => {
    const b1 = baseOf(song, rig, 1)
    const r = runPass(song, rig, b1, PULSE, 1)
    return !r.report.sections.some(s => /kept (its|their) scenes?/.test(s.reason))
  })())
}
{
  // SUGGESTION 11: a scene cue that also carries any effect theme (not only Rainbow/Colorloop) is not a plain scene: it is never dropped
  const rig = buildRig()
  const base0 = baseOf(synthetic, rig, 1)
  const S0 = sections[expectedSections[0]]
  for (const theme of ['strobe', 'scroll', 'none'] as const) {
    const marked = base0.map(e => (e.lightId === stripIds[0] && isScene(e) && inSection(e, S0) ? { ...e, parameters: { ...e.parameters, effectTheme: theme as never } } : e))
    const r = runPass(synthetic, rig, marked, PULSE, 1)
    const mine = marked.filter(e => e.lightId === stripIds[0] && isScene(e) && inSection(e, S0))
    check(`effect theme "${theme}": a scene cue that carries an effect theme is kept (never swapped, never changed)`, mine.length === 1 && mine.every(e => r.effects.some(x => keyOf(x) === keyOf(e))))
    check(`effect theme "${theme}": the strip's section is not switched for that strip, and the other strips are`,
      !(r.report.sceneSections?.switched ?? []).some(s => s.index === expectedSections[0] && s.lights.includes('H6176 2')))
  }
}
{
  // BLOCKING 1(b), crafted: a swapped strip has a plain cue that runs across the start of a neighbour's hardware cue (invalid
  // input on purpose: the planner never overlaps cues). The window of the section ends where the neighbour's cue starts, so
  // the pass trims that cue and drops its tail instead of letting a pulse run into the neighbour (it would cancel it).
  // In a valid timeline this guard is never reached (a light with a brushing neighbour sits out unless it is swapped, and a
  // swapped cue is already clamped), so only a crafted overlap can prove it.
  const rig = buildRig({ music: true })
  const base0 = shiftBoundaries(baseOf(synthetic, rig, 1), synthetic, -0.2)
  const id = stripIds[0]
  const first = runPass(synthetic, rig, base0, PULSE)
  let picked: { S: ShowSection; N: number; base: Effect[] } | undefined
  for (const sw of first.report.sceneSections?.switched ?? []) {
    const S = sections[sw.index]
    const hwNext = base0.find(e => e.lightId === id && isHardware(e) && e.startTime > S.endTime - 0.3 && e.startTime < S.endTime)
    if (!hwNext || picked) continue
    // make that neighbour a real, fixed one: a music mode (never swapped), starting 0.2 s before the section end
    const { nativeEffectName: _gone, ...rest } = hwNext.parameters
    void _gone
    const base = base0.map(e => (e === hwNext ? { ...e, parameters: { ...rest, goveeMusicMode: 'Rhythm' } } : e))
    const again = runPass(synthetic, rig, base, PULSE)
    if ((again.report.sceneSections?.switched ?? []).some(s => s.index === sw.index)) picked = { S, N: hwNext.startTime, base }
  }
  check('neighbour cue crafted: the premise: a switched section is followed by a hardware cue that starts inside its window', !!picked)
  if (picked) {
    const { S, N, base } = picked
    const extra: Effect = { id: 'x_plain', lightId: id, startTime: Math.round((N - 0.15) * 1000) / 1000, endTime: Math.round((N + 0.6) * 1000) / 1000, type: 'color' as Effect['type'], parameters: { color: { r: 90, g: 10, b: 10 }, brightness: 70 } }
    const crafted = [...base, extra]
    const r = runPass(synthetic, rig, crafted, PULSE)
    const mine = r.effects.filter(e => e.lightId === id)
    const hwAfter = mine.filter(e => isHardware(e) && e.startTime >= N - 1e-6)
    check('neighbour cue crafted: the neighbour\'s cue is kept once, byte for byte', hwAfter.length >= 1 && base.filter(e => e.lightId === id && isHardware(e) && Math.abs(e.startTime - N) < 1e-6).every(b => mine.filter(e => keyOf(e) === keyOf(b)).length === 1))
    check('neighbour cue crafted: no plain, flash, rest or tail of the window overlaps the neighbour\'s cue', mine.filter(e => !isHardware(e) && e.startTime >= S.startTime - 1e-6 && e.startTime < N + 1e-3).every(e => e.endTime <= N + 1e-3), mine.filter(e => !isHardware(e) && e.startTime < N && e.endTime > N + 1e-3).map(e => `${e.startTime}-${e.endTime}`).join())
    // the strip's own scene cue (the one that ends where the neighbour starts) runs 0.15 s into the neighbour: its plain stand-in stops at N
    const runs = base.map(e => (e.lightId === id && !isHardware(e) === false && isScene(e) && Math.abs(e.endTime - N) < 1e-6 ? { ...e, endTime: Math.round((N + 0.15) * 1000) / 1000 } : e))
    const overlapping = runs.filter(e => e.lightId === id && isScene(e) && Math.abs(e.endTime - (N + 0.15)) < 1e-3)
    const r2 = runPass(synthetic, rig, runs, PULSE)
    const mine2 = r2.effects.filter(e => e.lightId === id)
    const music = mine2.filter(e => !!e.parameters.goveeMusicMode && Math.abs(e.startTime - N) < 1e-6)
    check('neighbour cue crafted (scene cue overlapping the neighbour): the premise: the strip is still switched and its scene cue ran into the neighbour', overlapping.length === 1 && (r2.report.sceneSections?.switched ?? []).some(s => s.index === sections.indexOf(S) && s.lights.includes('H6176 2')))
    check('neighbour cue crafted (scene cue overlapping the neighbour): its plain stand-in ends where the neighbour starts, and the strip has no overlapping cues',
      music.length === 1 && mine2.filter(e => !isHardware(e) && e.startTime < N - 1e-3 && e.startTime >= S.startTime - 1e-6).every(e => e.endTime <= N + 1e-3) && overlapsOf(r2.effects, id) === 0, mine2.filter(e => e.startTime < N && e.endTime > N + 1e-3).map(e => `${e.startTime}-${e.endTime}`).join())
    // a scene cue of the strip that cannot become plain (a neighbour covers it): the strip is not switched at all, it keeps every scene of the section
    {
      const M: Effect = { id: 'x_music', lightId: id, startTime: Math.round((S.startTime - 3) * 1000) / 1000, endTime: Math.round((S.startTime + 0.35) * 1000) / 1000, type: 'color' as Effect['type'], parameters: { color: { r: 1, g: 2, b: 3 }, goveeMusicMode: 'Rhythm' } }
      const A: Effect = { id: 'x_scene_a', lightId: id, startTime: Math.round((S.startTime + 0.05) * 1000) / 1000, endTime: Math.round((S.startTime + 0.3) * 1000) / 1000, type: 'color' as Effect['type'], parameters: { color: { r: 4, g: 5, b: 6 }, nativeEffectName: 'Twinkle' } }
      const covered = [...base, M, A]
      const r3 = runPass(synthetic, rig, covered, PULSE)
      const ownScenes = covered.filter(e => e.lightId === id && isScene(e) && inSection(e, S))
      check('neighbour cue crafted (a scene that cannot become plain): the strip is not switched, keeps every scene cue of the section byte for byte and gets no flash there',
        ownScenes.length >= 2 && ownScenes.every(e => r3.effects.some(x => keyOf(x) === keyOf(e))) && !r3.effects.some(e => e.lightId === id && isFlash(e) && inSection(e, S)) && !(r3.report.sceneSections?.switched ?? []).some(s => s.index === sections.indexOf(S) && s.lights.includes('H6176 2')), `${ownScenes.length} scenes`)
    }
    check('neighbour cue crafted: nothing of the strip starts inside the neighbour\'s cue except what the input already had there (no tail is invented)',
      !mine.some(e => !isHardware(e) && e.startTime >= N + 1e-3 && e.startTime < hwAfter[0].endTime - 1e-3 && !crafted.some(c => keyOf(c) === keyOf(e))))
  }
}
{
  // a strip scene cue that is split in two inside a section: both halves are dropped and the report counts both
  const rig = buildRig()
  const base0 = baseOf(synthetic, rig, 1)
  const S0 = sections[expectedSections[0]]
  const target = base0.find(e => e.lightId === stripIds[0] && isScene(e) && inSection(e, S0))!
  const halfAt = Math.round(((target.startTime + target.endTime) / 2) * 1000) / 1000
  const split = base0.flatMap(e => (e === target ? [{ ...e, endTime: halfAt }, { ...e, id: 'split_b', startTime: halfAt }] : [e]))
  const r = runPass(synthetic, rig, split, PULSE)
  const sw = (r.report.sceneSections?.switched ?? []).find(s => s.index === expectedSections[0])
  const gone = split.filter(isScene).length - r.effects.filter(isScene).length
  check('split scene cue: both halves of the strip scene are dropped and the report says so (scenesDropped counts cues, not lights)',
    !!sw && sw.lights.length === 3 && !r.effects.some(e => e.lightId === stripIds[0] && isScene(e) && inSection(e, S0)) && gone === (r.report.sceneSections?.switched ?? []).reduce((n, s) => n + s.scenesDropped, 0) && sw.scenesDropped === sw.lights.length + 1, `${sw?.scenesDropped} dropped for ${sw?.lights.length} lights, ${gone} cues gone`)
}
{
  // a section the call budget drops keeps its scenes (the swap is only for what the ladder keeps), and the report does not call it switched
  const rig = buildRig()
  const base0 = baseOf(synthetic, rig, 1)
  const free = runPass(synthetic, rig, base0, PULSE)
  const freeSwitched = (free.report.sceneSections?.switched ?? []).map(s => s.index)
  // a counter that makes every pulse flash expensive: the ladder has to drop sections to fit
  const expensive = (effects: Effect[]) => effects.length + 14 * effects.filter(isFlash).length
  const tight = runPass(synthetic, rig, base0, PULSE, 1, { countCalls: expensive })
  const kept = (tight.report.sceneSections?.switched ?? []).map(s => s.index)
  const budgetDropped = freeSwitched.filter(i => !kept.includes(i))
  check('budget: the premise: the expensive counter makes the ladder drop at least one section that switches without budget pressure, and keep at least one', budgetDropped.length > 0 && kept.length > 0, `free ${freeSwitched} tight ${kept} steps ${tight.report.budgetSteps.join(' | ')}`)
  check('budget: a section the ladder dropped keeps every scene cue byte for byte, has no flash, and says its scenes were kept',
    budgetDropped.every(i => {
      const S1 = sections[i]
      const was = base0.filter(e => stripIds.includes(e.lightId) && inSection(e, S1))
      return was.every(e => tight.effects.some(x => keyOf(x) === keyOf(e))) && !tight.effects.some(e => stripIds.includes(e.lightId) && isFlash(e) && inSection(e, S1)) && tight.report.sections[i].status === 'dropped_budget' && /strip scenes were kept/i.test(tight.report.sections[i].reason)
    }), budgetDropped.map(i => tight.report.sections[i].status + ': ' + tight.report.sections[i].reason).join(' | '))
  check('budget: the scenes that are gone are exactly the ones in sections the report calls switched',
    base0.filter(isScene).length - tight.effects.filter(isScene).length === (tight.report.sceneSections?.switched ?? []).reduce((n, s) => n + s.scenesDropped, 0))
}
{
  // a strip whose own scene cue is too short to hold a pulse (0.45 s: longer than the 0.35 s brush slack, shorter than MIN_PULSED_CUE) is never a lane: it keeps its scene and is not reported as reverted
  const rig = buildRig()
  const base0 = baseOf(synthetic, rig, 1)
  const S0 = sections[expectedSections[0]]
  const tiny = base0.map(e => (e.lightId === stripIds[0] && isScene(e) && inSection(e, S0) ? { ...e, endTime: Math.round((e.startTime + 0.45) * 1000) / 1000 } : e))
  const r = runPass(synthetic, rig, tiny, PULSE)
  const row = r.report.sections[expectedSections[0]]
  check('short scene cue: the strip keeps its scene and never becomes a lane (so it is not listed as "kept its scene" after a failed swap)',
    tiny.filter(e => e.lightId === stripIds[0] && isScene(e) && inSection(e, S0)).every(e => r.effects.some(x => keyOf(x) === keyOf(e))) && !/kept its scene/.test(row.reason) && row.lights === 2 && /H6176 2(, [\w ]+)* sit out/.test(row.reason), row.reason)
}
for (const scope of ['peaks', 'no_calm'] as const) {
  // the real default scope is "peaks"; calm sections are excluded by "no_calm"
  const rig = buildRig()
  const k = plan(rig, { pulse: settingsOf({ scope }) })
  const p = plan(rig, { pulse: settingsOf({ scope, sceneSections: 'pulse' }) })
  const rp = report(p)
  const info = rp.sceneSections
  const inScope = (r: PulseLockReport['sections'][number]) => (scope === 'peaks' ? r.tier === 'peak' || /chorus/i.test(r.label) : r.tier !== 'calm')
  const expected = report(k).sections.filter(s => s.status === 'no_lights' && s.pulsesFound > 0 && /^Every pulse light runs a scene or device effect here/.test(s.reason)).map(s => s.index)
  check(`scope ${scope}: keep skips sections only because of scenes (the premise), all in scope`, expected.length > 0 && expected.every(i => inScope(rp.sections[i])), `${expected}`)
  check(`scope ${scope}: exactly those sections switch`, JSON.stringify((info?.switched ?? []).map(s => s.index).sort((a, b) => a - b)) === JSON.stringify(expected))
  check(`scope ${scope}: sections outside the scope are not switched, keep every scene cue and are reported as not in scope`,
    rp.sections.filter(r => !inScope(r)).every(r => r.status === 'not_in_scope' && rig.filter(l => stripIds.includes(l.id)).every(l => sameCues(k.effects.filter(e => e.lightId === l.id && inSection(e, sections[r.index])), p.effects.filter(e => e.lightId === l.id && inSection(e, sections[r.index]))))))
  check(`scope ${scope}: no calm section is switched${scope === 'no_calm' ? ' (calm sections are excluded)' : ''}`, (info?.switched ?? []).every(s => rp.sections[s.index].tier !== 'calm'))
  const kb = breakdownOf(rig, k)
  const pb = breakdownOf(rig, p)
  check(`scope ${scope}: cloud calls do not increase, the shared ceiling holds, the local budget holds`,
    pb.cloud <= kb.cloud && cloudPeak(pb) <= cloudPeak(kb) && rp.callsGrouped <= rp.ceiling && pb.localFast + pb.localSlow <= lockedCueBudget(DURATION, 'normal'), `cloud ${kb.cloud}->${pb.cloud}, ${rp.callsGrouped}/${rp.ceiling}`)
  check(`scope ${scope}: every switched strip flashes, no scene is left in a switched section, other lights are untouched`,
    (info?.switched ?? []).every(s => stripIds.every(id => p.effects.some(e => e.lightId === id && isFlash(e) && inSection(e, sections[s.index])) && !p.effects.some(e => e.lightId === id && isScene(e) && inSection(e, sections[s.index]))))
    && showLights(rig).filter(l => !stripIds.includes(l.id)).every(l => sameCues(k.effects.filter(e => e.lightId === l.id), p.effects.filter(e => e.lightId === l.id))))
  console.log(`scope ${scope}: ${info?.switched.length ?? 0} of ${rp.sections.length} sections switched, ${rp.pulsesKept} pulses, ${rp.callsGrouped}/${rp.ceiling} calls, cloud ${kb.cloud} -> ${pb.cloud}`)
}
{
  // two-lane export (fast and slow script): strips are in the fast lane, no race warning, no scene call where a strip pulses
  const rig = buildRig()
  const laneRun = (effects: Effect[]) => {
    const g = new YamlGenerator()
    const lanes = g.generateTwoLaneScripts(rig, effects, { ...CONFIG, groupCalls: true }, DURATION)
    return { lanes, warnings: g.getWarnings() }
  }
  const a = laneRun(keepPlan.effects)
  const b = laneRun(pulsePlan.effects)
  check('two-lane: pulse mode adds no warning (no "Two lanes:" race, no more warnings than keep)', !b.warnings.some(w => /Two lanes:/.test(w)) && b.warnings.length <= a.warnings.length, b.warnings.join(' | '))
  check('two-lane: the strips run in the fast lane and the LIFX lamp in the slow lane, as with keep', JSON.stringify(b.lanes.lanes) === JSON.stringify(a.lanes.lanes) && stripIds.every(id => b.lanes.lanes.fast.includes(id)))
  const fast = readCalls(b.lanes.fastScript)
  const slow = readCalls(b.lanes.slowScript)
  const stripEntities = stripIds.map(id => (rigScene.find(l => l.id === id) as Light).entityId)
  const flashesTotal = pulsePlan.effects.filter(e => stripIds.includes(e.lightId) && isFlash(e)).length
  check('two-lane: the fast script carries the strips\' colour calls (flashes included) and the slow script carries none of them',
    fast.filter(c => c.entities.some(x => stripEntities.includes(x)) && /rgb_color/.test(c.data)).length > 0 && !slow.some(c => c.entities.some(x => stripEntities.includes(x))) && flashesTotal > 0)
  check('two-lane: no call to a scene entity inside a switched section except the scene cues that still start there (whole section, last 0.35 s included)',
    (sceneInfo?.switched ?? []).every(info => stripIds.every(id => {
      const strip = rigScene.find(l => l.id === id) as Light
      const S = sections[info.index]
      const win = [...fast, ...slow].filter(c => c.t >= S.startTime - 0.002 && c.t <= S.endTime + 0.002 && c.entities.includes(strip.sceneEntityId as string) && c.service === 'light.turn_on')
      return win.length === pulsePlan.effects.filter(e => e.lightId === id && isScene(e) && e.startTime >= S.startTime - 0.002 && e.startTime <= S.endTime + 0.002).length
    })))
  const kbTwo = breakdownOf(rigScene, keepPlan, true)
  const pbTwo = breakdownOf(rigScene, pulsePlan, true)
  check('two-lane: cloud calls do not increase and the fast lane takes the pulses', pbTwo.cloud < kbTwo.cloud && pbTwo.localFast > kbTwo.localFast && pbTwo.localSlow <= kbTwo.localSlow + 0, `${kbTwo.cloud}->${pbTwo.cloud}, fast ${kbTwo.localFast}->${pbTwo.localFast}, slow ${kbTwo.localSlow}->${pbTwo.localSlow}`)
  console.log(`two-lane export: warnings keep ${a.warnings.length} / pulse ${b.warnings.length}; fast calls ${fast.length}, slow calls ${slow.length}`)
}

console.log('\nsync score, "keep scenes" -> "pulse on notes instead" (window +/-60 ms, the analyzer\'s beat grid):')
for (const r of rows) console.log(`  ${r.name}: ${r.sw} sections switched\n    before: ${fmt(r.before)}\n    after:  ${fmt(r.after)}`)
console.log(`\nscenepulse checks: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
