/**
 * Headless checks for the per-light "In show" switch (`Light.inShow`, `src/services/lightsInShow.ts`). Run with
 * `yarn check:inshow`. No audio, no network, no Home Assistant, no hardware: it plans and exports in memory.
 *
 * Fixture: a Carol-like show (152 BPM, 3/4 ostinato, three energy plateaus) planned on a 15-light stand-in rig whose first
 * strip is the backyard strip (name `H6176`, entity `light.h6176`, with its own scene entity). `Math.random` throws.
 *
 * What it proves: a light with `inShow === false` gets zero cues in locked and non-locked plans (with and without Pulse
 * Lock, so zero pulse cues too) and the other lights' plan is exactly the plan of a rig that never had it; the exporter
 * never touches it in the single, automation, per-light and two-lane exports (no cue, no start turn-off, no end turn-off,
 * no scene entity), even when the effects still hold cues for it, and each export equals the export of a rig without that
 * light; the call estimate excludes it; the pulse group lists it as "not in show"; plans are deterministic; `inShow`
 * survives the sanitizer only as a boolean, a light saved without the field is in the show and unchanged byte for byte,
 * and a loaded show cannot silently bring back a light this browser switched out. A mutation (the same checker run on the
 * plan of a rig where the filter is off) must fail.
 */
import { YamlGenerator } from '../src/services/yamlGenerator'
import {
  estimateCallsByTransport, estimateLaneCalls, estimateServiceCalls, evaluateCallEstimateWarning,
} from '../src/services/showCallEstimate'
import { diffPlanSettings, normalizePlanSettings, planShowDetailed } from '../src/services/planShow'
import {
  DEFAULT_PULSE_LOCK_SETTINGS, describePulseLights, pulseEligibility, pulseParticipants, type PulseLockSettings,
} from '../src/services/pulseLock'
import type { PulseOnset } from '../src/services/pulseExtractor'
import {
  carryOverInShow, cuesInShow, describeShowLightChanges, hoverLabelWithShowState, isInShow, lightsNotInShow, notInShowLabel,
  partitionShowCues, pulseGroupCountText, sanitizeInShow, showLightRefs, showLights,
} from '../src/services/lightsInShow'
import { abbreviateLabel, labelsOverlap, layoutLabelBlocks } from '../src/services/labelLayout'
import { deriveSections, labelSections, splitSectionsByPhrase } from '../src/services/songStructure'
import {
  COLOR_THEMES, EffectType, GlobalEffectType, LightType, type Effect, type ExportConfig, type GlobalEffect, type Light, type TimelinePoint,
} from '../src/types/models'

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) passed++
  else {
    failed++
    console.error(`FAIL ${name}${detail ? `: ${detail}` : ''}`)
  }
}

Math.random = () => { throw new Error('Math.random must not be used') }

const mulberry32 = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const round3 = (v: number) => Math.round(v * 1000) / 1000

// ---------- the song ----------
const DURATION = 133
const BPM = 152
const beatLen = 60 / BPM
const STEP = 0.05
const timeline: TimelinePoint[] = []
for (let i = 0; i * STEP <= DURATION; i++) {
  const time = round3(i * STEP)
  const sinceBeat = time % beatLen
  const envelope = Math.exp(-sinceBeat / (beatLen * 0.35))
  const level = time < 30 ? 15 + (time / 30) * 55 : time < 70 ? 70 : time < 100 ? 95 : time < 115 ? 60 : 35
  timeline.push({
    time, beat: sinceBeat < STEP,
    bass: Math.min(100, level * 0.5 + 20 * envelope), mid: Math.min(100, level * 0.8 + 8 * envelope),
    high: Math.min(100, level * 0.4 + 5 * envelope), volume: Math.min(100, level + 4 * envelope),
  })
}
const sections = labelSections(timeline, splitSectionsByPhrase(deriveSections(timeline, DURATION), timeline, BPM, DURATION))
const onsets: PulseOnset[] = []
{
  const rand = mulberry32(2026)
  const bar = 3 * beatLen
  for (let b = 0; b * bar + 0.37 < DURATION; b++) {
    for (const beat of [0, 1, 1.5, 2]) {
      const t = 0.37 + b * bar + beat * beatLen
      if (t >= DURATION || rand() < 0.1) continue
      onsets.push({ time: round3(t), strength: 90, pitchHz: 0 })
    }
  }
}

// ---------- the 15-light stand-in rig; the backyard strip is `H6176` ----------
const scenes = ['Twinkle', 'Candlelight', 'Snowflake', 'Energetic', 'Breathe', 'Crossing', 'Christmas']
const BACKYARD_ENTITY = 'light.h6176'
const BACKYARD_SCENE_ENTITY = 'light.h6176_scenes'
const makeRig = (): Light[] => {
  const rig: Light[] = []
  const add = (type: LightType, extra: Partial<Light> = {}) => {
    const k = rig.length + 1
    rig.push({
      id: `rig-${k}`, name: `Rig ${k}`, type, position: { x: 40 + k * 30, y: 80 },
      entityId: `${type === LightType.GeenioSocket ? 'switch' : 'light'}.rig_${k}`, ...extra,
    })
  }
  add(LightType.GoveeStrip, {
    id: 'backyard', name: 'H6176', entityId: BACKYARD_ENTITY, sceneEntityId: BACKYARD_SCENE_ENTITY, sceneEffects: scenes,
    hasSegments: true, segmentCount: 10, supportedEffects: scenes,
    musicModeEntityId: 'select.h6176_music_mode', supportedMusicModes: ['Energic', 'Rhythm'],
  })
  for (let i = 0; i < 2; i++) {
    add(LightType.GoveeStrip, {
      hasSegments: true, segmentCount: 10, supportedEffects: scenes,
      musicModeEntityId: `select.rig_strip_${i}_music_mode`, supportedMusicModes: ['Energic', 'Rhythm'],
    })
  }
  add(LightType.GoveeStripWhite)
  for (let i = 0; i < 3; i++) add(LightType.LifxBulb, { supportedEffects: ['colorloop', 'pulse', 'morph', 'flame'] })
  for (let i = 0; i < 3; i++) add(LightType.GoveeBulb, { supportedEffects: scenes })
  for (let i = 0; i < 5; i++) add(LightType.GeenioSocket)
  return rig
}
const included = makeRig()
const withoutBackyard = included.filter(l => l.id !== 'backyard')
const excluded: Light[] = included.map(l => (l.id === 'backyard' ? { ...l, inShow: false } : l))

const advent = COLOR_THEMES.find(t => t.name === 'Advent')!
const sceneChoreography = COLOR_THEMES.find(t => t.name === 'Scene Choreography')!
const pulseOn: PulseLockSettings = { ...DEFAULT_PULSE_LOCK_SETTINGS, enabled: true, scope: 'all' }

interface PlanCase { name: string; theme: typeof advent; pulse?: PulseLockSettings; allowDeviceEffects: boolean; variation: number }
const planCases: PlanCase[] = [
  { name: 'locked (Advent)', theme: advent, allowDeviceEffects: false, variation: 1 },
  { name: 'locked + pulse lock', theme: advent, pulse: pulseOn, allowDeviceEffects: false, variation: 1 },
  { name: 'locked + pulse lock, variation 2', theme: advent, pulse: pulseOn, allowDeviceEffects: false, variation: 2 },
  { name: 'locked + device effects', theme: advent, allowDeviceEffects: true, variation: 1 },
  { name: 'non-locked (Scene Choreography)', theme: sceneChoreography, allowDeviceEffects: false, variation: 1 },
  { name: 'non-locked + pulse lock', theme: sceneChoreography, pulse: pulseOn, allowDeviceEffects: false, variation: 1 },
]
const plan = (c: PlanCase, lights: Light[]) => {
  let id = 0
  return planShowDetailed({
    lights, timeline, sections, bpm: BPM, duration: DURATION, theme: c.theme, density: 'sparse', premade: true,
    variation: c.variation, allowDeviceEffects: c.allowDeviceEffects, pulseLock: c.pulse, onsets,
    pulseLockBase: c.pulse ? true : undefined, newId: () => `plan_${++id}`,
  })
}

/** What must be true of a plan made for a rig where `lightId` is not in the show. Returns the problems found. */
const planProblems = (effects: Effect[], lightId: string): string[] => {
  const problems: string[] = []
  const own = effects.filter(e => e.lightId === lightId)
  if (own.length > 0) problems.push(`${own.length} cue(s) for the excluded light`)
  const pulses = own.filter(e => e.parameters.pulseLock || e.parameters.pulseFlash)
  if (pulses.length > 0) problems.push(`${pulses.length} pulse cue(s) for the excluded light`)
  const scenesCues = own.filter(e => e.parameters.nativeEffectName)
  if (scenesCues.length > 0) problems.push(`${scenesCues.length} scene cue(s) for the excluded light`)
  return problems
}

// ---------- 1. plans ----------
for (const c of planCases) {
  const base = plan(c, included)
  const mine = base.effects.filter(e => e.lightId === 'backyard')
  check(`${c.name}: fixture gives the backyard strip cues when it is in the show`, mine.length > 0, `${mine.length} cues`)
  const planned = plan(c, excluded)
  const problems = planProblems(planned.effects, 'backyard')
  check(`${c.name}: excluded light has zero cues, pulse cues and scene cues`, problems.length === 0, problems.join('; '))
  check(`${c.name}: the plan equals the plan of a rig that never had the light`,
    JSON.stringify(planned.effects) === JSON.stringify(plan(c, withoutBackyard).effects))
  check(`${c.name}: the plan is deterministic`, JSON.stringify(planned.effects) === JSON.stringify(plan(c, excluded).effects))
  check(`${c.name}: mutation (filter off) is caught`, planProblems(base.effects, 'backyard').length > 0)
  if (c.pulse) {
    check(`${c.name}: pulse lock still pulses other lights`, planned.effects.some(e => e.parameters.pulseLock && e.lightId !== 'backyard'))
    check(`${c.name}: pulse report has the excluded light in neither the participants nor the pulse-eligible lights`,
      !!planned.pulse && planned.pulse.participants.every(p => p.lightId !== 'backyard') &&
      JSON.stringify(planned.pulse.participants) === JSON.stringify(plan(c, withoutBackyard).pulse?.participants))
  }
}

// every other light (every type) can be excluded the same way; all of them excluded gives an empty plan
for (const type of [LightType.LifxBulb, LightType.GeenioSocket, LightType.GoveeBulb, LightType.GoveeStripWhite]) {
  const target = included.find(l => l.type === type)!
  const lights = included.map(l => (l.id === target.id ? { ...l, inShow: false } : l))
  const planned = plan(planCases[1], lights)
  check(`${type}: excluded light has no cues`, planProblems(planned.effects, target.id).length === 0)
}
{
  const nothing = included.map(l => ({ ...l, inShow: false }))
  let threw = ''
  let effects: Effect[] = [{} as Effect]
  try { effects = plan(planCases[1], nothing).effects } catch (error) { threw = String(error) }
  check('every light excluded: the planner returns no cues and does not throw', threw === '' && effects.length === 0, threw)
}

// ---------- 2. exports ----------
const CONFIG: ExportConfig = { mqttTopic: 'fixture/topic', scriptName: 'In Show Fixture', transitionSpeed: 0.3 }
const lockedEffects = plan(planCases[1], included).effects // cues for the backyard strip included: the exporter must still drop them
const sceneEffects = plan(planCases[4], included).effects
const touchesBackyard = (text: string) => /h6176/i.test(text)
const startOff = (yaml: string) => /Turn off all lights at start/.test(yaml)
const endOff = (yaml: string) => /Turn off all lights at end/.test(yaml)

for (const [label, effects] of [['locked pulse plan', lockedEffects], ['scene choreography plan', sceneEffects]] as const) {
  check(`${label}: the effects do hold cues for the backyard strip (the exporter must drop them)`, effects.some(e => e.lightId === 'backyard'))
  for (const group of [false, true]) {
    const config = { ...CONFIG, groupCalls: group }
    const withFlag = new YamlGenerator().generateScriptOnly(excluded, effects, config, DURATION)
    const withoutLight = new YamlGenerator().generateScriptOnly(withoutBackyard, effects, config, DURATION)
    const withLight = new YamlGenerator().generateScriptOnly(included, effects, config, DURATION)
    check(`${label} single${group ? ' grouped' : ''}: no call, scene entity or turn-off touches the backyard strip`, !touchesBackyard(withFlag))
    check(`${label} single${group ? ' grouped' : ''}: the export still turns the other lights off at start and end`, startOff(withFlag) && endOff(withFlag))
    check(`${label} single${group ? ' grouped' : ''}: the export equals the export of a rig without the light`, withFlag === withoutLight)
    check(`${label} single${group ? ' grouped' : ''}: mutation (light in the show) is caught`, touchesBackyard(withLight))
  }
  const automation = new YamlGenerator().generateAutomation(excluded, effects, CONFIG, DURATION)
  check(`${label} automation export: the backyard strip is not touched`, !touchesBackyard(automation))

  const perLight = new YamlGenerator().generatePerLightScripts(excluded, effects, CONFIG, DURATION)
  const perLightWithout = new YamlGenerator().generatePerLightScripts(withoutBackyard, effects, CONFIG, DURATION)
  check(`${label} per-light export: no script for the backyard strip`,
    perLight.lightScripts.every(s => s.lightId !== 'backyard' && s.entityId !== BACKYARD_ENTITY) &&
    !touchesBackyard(perLight.coordinatorScript) && !touchesBackyard(perLight.automation) &&
    perLight.lightScripts.every(s => !touchesBackyard(s.script)))
  check(`${label} per-light export: equals the export of a rig without the light`, JSON.stringify(perLight) === JSON.stringify(perLightWithout))
  check(`${label} per-light export: every other light keeps its start and end turn-off`,
    perLight.lightScripts.length > 0 &&
    perLight.lightScripts.every(s => /Turn off at start/.test(s.script) && /Turn off at end/.test(s.script)))
  const perLightIncluded = new YamlGenerator().generatePerLightScripts(included, effects, CONFIG, DURATION)
  check(`${label} per-light export: mutation (light in the show) is caught`, perLightIncluded.lightScripts.some(s => s.lightId === 'backyard'))

  const lanes = new YamlGenerator().generateTwoLaneScripts(excluded, effects, CONFIG, DURATION)
  const lanesWithout = new YamlGenerator().generateTwoLaneScripts(withoutBackyard, effects, CONFIG, DURATION)
  check(`${label} two-lane export: no lane, coordinator or automation touches the backyard strip`,
    !touchesBackyard(lanes.fastScript) && !touchesBackyard(lanes.slowScript) && !touchesBackyard(lanes.coordinatorScript) &&
    !touchesBackyard(lanes.automation) && !lanes.lanes.fast.includes('backyard') && !lanes.lanes.slow.includes('backyard'))
  check(`${label} two-lane export: equals the export of a rig without the light`, JSON.stringify(lanes) === JSON.stringify(lanesWithout))
  check(`${label} two-lane export: both lanes still open and close the show`,
    startOff(lanes.fastScript) && endOff(lanes.fastScript) && startOff(lanes.slowScript) && endOff(lanes.slowScript))
  const lanesIncluded = new YamlGenerator().generateTwoLaneScripts(included, effects, CONFIG, DURATION)
  check(`${label} two-lane export: mutation (light in the show) is caught`, touchesBackyard(lanesIncluded.fastScript + lanesIncluded.slowScript))

  // ---------- 3. the call estimate ----------
  for (const group of [false, true]) {
    const a = estimateServiceCalls(effects, excluded, DURATION, undefined, undefined, group)
    const b = estimateServiceCalls(effects, withoutBackyard, DURATION, undefined, undefined, group)
    const c = estimateServiceCalls(effects, included, DURATION, undefined, undefined, group)
    check(`${label} estimate${group ? ' grouped' : ''}: excludes the light (${a} = ${b}, with it ${c})`, a === b && c > a)
  }
  const laneA = estimateLaneCalls(effects, excluded, DURATION)
  const laneB = estimateLaneCalls(effects, withoutBackyard, DURATION)
  const laneC = estimateLaneCalls(effects, included, DURATION)
  check(`${label} lane estimate: excludes the light (${laneA.total} = ${laneB.total}, with it ${laneC.total})`,
    JSON.stringify(laneA) === JSON.stringify(laneB) && laneC.total > laneA.total)
  const byTransportA = estimateCallsByTransport(effects, excluded, DURATION, undefined, undefined, { groupCalls: true })
  const byTransportB = estimateCallsByTransport(effects, withoutBackyard, DURATION, undefined, undefined, { groupCalls: true })
  check(`${label} transport estimate: excludes the light`, JSON.stringify(byTransportA) === JSON.stringify(byTransportB))
}

// the warning's cloud and relay allowance does not count a light that is not in the show
{
  const cloudHeavy = (lights: Light[]) => evaluateCallEstimateWarning({
    breakdown: { localFast: 0, localSlow: 0, cloud: 50, relay: 0, coordinator: 0, total: 50 },
    lights, duration: DURATION, density: 'sparse', paletteLocked: true,
  })
  const cloudBulb = included.find(l => l.type === LightType.GoveeBulb)!
  const flagged = included.map(l => (l.id === cloudBulb.id ? { ...l, inShow: false } : l))
  check('warning: a cloud light that is not in the show adds no cloud allowance',
    cloudHeavy(flagged).limits.cloud < cloudHeavy(included).limits.cloud &&
    cloudHeavy(flagged).limits.cloud === cloudHeavy(included.filter(l => l.id !== cloudBulb.id)).limits.cloud)
}

// ---------- 4. the pulse group ----------
{
  const eligibility = pulseEligibility(excluded[0])
  check('pulse group: the excluded strip is not eligible and says "not in show"', !eligibility.eligible && /^Not in show/.test(eligibility.reason), eligibility.reason)
  const infos = describePulseLights(excluded)
  check('pulse group: it is listed with the not-in-show reason',
    infos.some(i => i.lightId === 'backyard' && !i.eligible && /^Not in show/.test(i.reason)))
  check('pulse group: it is not a participant, with an empty or explicit group',
    !pulseParticipants(excluded, { lightIds: [] }).some(l => l.id === 'backyard') &&
    !pulseParticipants(excluded, { lightIds: ['backyard', 'rig-2'] }).some(l => l.id === 'backyard') &&
    pulseParticipants(included, { lightIds: [] }).some(l => l.id === 'backyard'))
}

// ---------- 5. helpers, sanitizer, load behaviour ----------
{
  check('isInShow: absent and true are in the show, false is not',
    isInShow({}) && isInShow({ inShow: true }) && !isInShow({ inShow: false }))
  const before = JSON.stringify(excluded)
  check('showLights keeps order, drops only the excluded light, leaves the input alone',
    JSON.stringify(showLights(excluded).map(l => l.id)) === JSON.stringify(withoutBackyard.map(l => l.id)) &&
    lightsNotInShow(excluded).map(l => l.id).join() === 'backyard' && JSON.stringify(excluded) === before)

  const rejected: unknown[] = ['false', 'true', 'no', 0, 1, null, {}, [], 'off']
  for (const value of rejected) {
    const cleaned = sanitizeInShow({ id: 'x', inShow: value as boolean })
    check(`sanitizer drops a non-boolean inShow (${JSON.stringify(value)}) so the light is in the show`,
      !('inShow' in cleaned) && isInShow(cleaned))
  }
  check('sanitizer keeps a boolean false and true', sanitizeInShow({ inShow: false }).inShow === false && sanitizeInShow({ inShow: true }).inShow === true)
  const legacy = included[3]
  check('a light saved without the field loads included and unchanged byte for byte',
    JSON.stringify(sanitizeInShow(legacy)) === JSON.stringify(legacy) && !('inShow' in sanitizeInShow(legacy)) && isInShow(sanitizeInShow(legacy)))
  check('a light round-trips through JSON (storage, show file) with inShow false intact',
    JSON.parse(JSON.stringify(sanitizeInShow(excluded[0]))).inShow === false)

  const current = { inShow: false }
  check('load: a show without the field cannot bring back a light this browser switched out',
    carryOverInShow({ inShow: undefined }, current).inShow === false && carryOverInShow({}, current).inShow === false)
  check('load: a show that states inShow wins',
    carryOverInShow({ inShow: true }, current).inShow === true && carryOverInShow({ inShow: false }, undefined).inShow === false)
  check('load: nothing is added when this browser has no exclusion',
    !('inShow' in carryOverInShow({}, undefined)) && !('inShow' in carryOverInShow({}, {})) && !('inShow' in carryOverInShow({}, { inShow: true })))
}

// ---------- 6. stale snapshot, hidden stale cues, pulse count, labels ----------
{
  // 6a. the generation snapshot remembers which lights were in the show; toggling one makes it stale and names it
  const snapshotFor = (lights: Light[]) => normalizePlanSettings({ themeName: 'Advent', pulseLock: pulseOn, lightsInShow: showLightRefs(lights) })
  const generated = snapshotFor(included)
  const diffs = diffPlanSettings(generated, snapshotFor(excluded))
  check('stale: switching the backyard strip out of the show makes the snapshot stale, naming it', diffs.length === 1 && diffs[0] === 'lights in show (H6176 off)', diffs.join('|'))
  check('stale: switching it back on is not stale', !diffPlanSettings(generated, snapshotFor(included.map(l => ({ ...l, inShow: true })))).length)
  check('stale: a snapshot without lights (older show) is never stale for the lights', diffPlanSettings(normalizePlanSettings({ themeName: 'Advent', pulseLock: pulseOn }), snapshotFor(excluded)).length === 0)
  check('stale: mutation (snapshot built without lights) misses the toggle', diffPlanSettings(generated, normalizePlanSettings({ themeName: 'Advent', pulseLock: pulseOn })).length === 0)
  check('describeShowLightChanges: on, off and a cut list',
    describeShowLightChanges([{ id: 'a', name: 'A' }], [{ id: 'b', name: 'B' }]).join() === 'A off,B on' &&
    describeShowLightChanges([], []).length === 0 &&
    describeShowLightChanges(showLightRefs(included), []).slice(-1)[0] === `+${included.length - 4} more`)

  // 6b. cues generated for a light that is now excluded stay stored, but no reader counts or plays them
  const stored = plan(planCases[1], included).effects // includes backyard cues, like a timeline generated before the light was switched out
  const mine = stored.filter(e => e.lightId === 'backyard')
  const part = partitionShowCues(stored, excluded)
  check('hidden cues: every stored backyard cue is hidden, nothing else is, order kept',
    part.hidden.length === mine.length && part.hiddenByLight.get('backyard') === mine.length && part.inShow.length === stored.length - mine.length &&
    JSON.stringify(part.inShow) === JSON.stringify(stored.filter(e => e.lightId !== 'backyard')))
  check('hidden cues: the stored list still holds them (they disappear on regenerate, not on toggle)', stored.some(e => e.lightId === 'backyard') && cuesInShow(stored, included).length === stored.length)
  check('hidden cues: the regenerated plan for the excluded rig has none of them', !plan(planCases[1], excluded).effects.some(e => e.lightId === 'backyard'))
  for (const group of [false, true]) {
    const viaHelper = estimateServiceCalls(cuesInShow(stored, excluded), excluded, DURATION, undefined, undefined, group)
    const withoutLight = estimateServiceCalls(stored.filter(e => e.lightId !== 'backyard'), withoutBackyard, DURATION, undefined, undefined, group)
    check(`hidden cues: estimate${group ? ' grouped' : ''} through the helper equals a rig that never had the light (${viaHelper})`, viaHelper === withoutLight)
  }
  const at = mine[Math.floor(mine.length / 2)].startTime
  const playingAt = (lights: Light[]) => cuesInShow(stored, lights).filter(e => e.startTime <= at && e.endTime >= at)
  check('hidden cues: the preview plays the other lights and not the excluded one',
    playingAt(included).some(e => e.lightId === 'backyard') && !playingAt(excluded).some(e => e.lightId === 'backyard') && playingAt(excluded).length > 0)
  check('hidden cues: mutation (raw list instead of the helper) counts the stale cues', stored.length - cuesInShow(stored, excluded).length === mine.length && mine.length > 0)
  check('hidden cues: the row label says "(stale cues hidden)" with stale cues and plain "not in show" without',
    notInShowLabel(part.hiddenByLight.get('backyard')) === 'not in show (stale cues hidden)' && notInShowLabel(plan(planCases[1], excluded).effects.filter(e => e.lightId === 'backyard').length) === 'not in show')

  // 6c. the pulse group "N of M" counts only the lights in the show
  check('pulse group: "N of M" counts only the lights in the show',
    pulseGroupCountText(pulseParticipants(excluded, { lightIds: [] }).length, excluded) === `${pulseParticipants(excluded, { lightIds: [] }).length} of ${included.length - 1}` &&
    pulseGroupCountText(1, included) === `1 of ${included.length}`)
  check('pulse group: mutation (all lights counted) is caught', pulseGroupCountText(1, excluded) !== `1 of ${excluded.length}`)

  // 6d. the 3D hover tooltip says "not in show"
  check('3D hover: an excluded light says "not in show", an included one does not',
    hoverLabelWithShowState('Back yard', [excluded[0]]) === 'Back yard: not in show' && hoverLabelWithShowState('Back yard', [included[0]]) === 'Back yard')

  // 6e. 2D labels: close lights never overprint, long names are abbreviated, spread lights are untouched
  const measure = (text: string) => text.length * 6 // fixed 6 px per character
  const lines = (name: string) => [{ text: name, font: '11px sans-serif', color: '#fff' }]
  const close = ['Front porch left', 'Front porch right', 'Front porch centre', 'Front porch lamp', 'Porch rail 1', 'Porch rail 2'].map((name, i) => ({
    id: `p${i}`, x: 100 + i * 14, y: 145, lines: i % 2 ? [...lines(name), { text: 'NOT IN SHOW', font: 'bold 10px sans-serif', color: '#f59e0b' }] : lines(name),
  }))
  const crowded = layoutLabelBlocks(close, measure)
  check('labels: six lights 14 px apart get six labels that do not overlap', crowded.length === 6 && !labelsOverlap(crowded))
  check('labels: the layout stacked or abbreviated (it did not leave them on top of each other)', crowded.some(l => l.dy > 0 || l.abbreviated))
  check('labels: the result keeps the input order and ids', crowded.map(l => l.id).join() === close.map(b => b.id).join())
  check('labels: the layout does not depend on the order of the lights',
    JSON.stringify(layoutLabelBlocks([...close].reverse(), measure).map(l => [l.id, l.y, l.lines[0].text]).sort()) === JSON.stringify(crowded.map(l => [l.id, l.y, l.lines[0].text]).sort()))
  const spread = [0, 1, 2].map(i => ({ id: `s${i}`, x: 100 + i * 200, y: 145, lines: lines('Front porch left') }))
  const apart = layoutLabelBlocks(spread, measure)
  check('labels: lights far apart keep their labels exactly where they were', apart.every((l, i) => l.dy === 0 && !l.abbreviated && l.y === spread[i].y && l.lines[0].text === 'Front porch left'))
  check('labels: a long name is cut with an ellipsis and short names are untouched',
    abbreviateLabel('Front porch left', '11px', 40, measure).endsWith('…') && measure(abbreviateLabel('Front porch left', '11px', 40, measure)) <= 40 && abbreviateLabel('Roof', '11px', 40, measure) === 'Roof')
  check('labels: mutation (labels left where they are) overlaps, so the overlap check can fail',
    labelsOverlap(close.map(b => ({ ...b, dy: 0, abbreviated: false, box: { left: b.x - 40, right: b.x + 40, top: b.y - 10, bottom: b.y + 3 } }))))
  const stackedEvery = layoutLabelBlocks(Array.from({ length: 9 }, (_, i) => ({ id: `q${i}`, x: 50, y: 100, lines: lines('Same spot') })), measure)
  check('labels: nine lights on the same spot still get nine non-overlapping labels', !labelsOverlap(stackedEvery) && stackedEvery.length === 9)
}

// ---------- 7. a light in the show that points at an entity of a light that is not in the show ----------
{
  // Rig 2 (in the show) is wired to the backyard strip's scene entity and music-mode select, as happens when two strips share
  // one Home Assistant device. The backyard strip is switched out, so the export must never write those entities.
  const shared = (backyardInShow: boolean): Light[] => included.map(l => {
    if (l.id === 'backyard') return { ...l, inShow: backyardInShow }
    if (l.id === 'rig-2') return { ...l, sceneEntityId: BACKYARD_SCENE_ENTITY, musicModeEntityId: 'select.h6176_music_mode' }
    return l
  })
  const sharedEffects: Effect[] = [
    { id: 's-col', lightId: 'rig-2', startTime: 0, endTime: 4, type: EffectType.Color, parameters: { color: { r: 255, g: 0, b: 0 }, brightness: 80, transition: 0 } },
    { id: 's-scene', lightId: 'rig-2', startTime: 5, endTime: 8, type: EffectType.Color, parameters: { brightness: 80, nativeEffectName: 'Twinkle' } },
    { id: 's-music', lightId: 'rig-2', startTime: 9, endTime: 12, type: EffectType.Color, parameters: { brightness: 80, goveeMusicMode: 'Energic' } },
  ]
  for (const group of [false, true]) {
    const gen = new YamlGenerator()
    const out = gen.generateScriptOnly(shared(false), sharedEffects, { ...CONFIG, groupCalls: group }, 20)
    const warnings = gen.getWarnings()
    check(`shared entity${group ? ' grouped' : ''}: nothing in the export writes the excluded strip's scene entity or music-mode select`,
      !touchesBackyard(out) && !/h6176_music_mode/.test(out), warnings.join(' | '))
    check(`shared entity${group ? ' grouped' : ''}: the in-show light is still lit (the scene falls back to nothing, the music mode to a turn-on)`,
      /light\.rig_2/.test(out) && /light\.turn_on/.test(out))
    check(`shared entity${group ? ' grouped' : ''}: the exporter warns about both the scene entity and the music-mode entity`,
      warnings.some(w => /Rig 2/.test(w) && /scene entity/.test(w) && /not in the show/.test(w)) && warnings.some(w => /Rig 2/.test(w) && /music mode entity/.test(w) && /not in the show/.test(w)), warnings.join(' | '))
    const gen2 = new YamlGenerator()
    const withBackyard = gen2.generateScriptOnly(shared(true), sharedEffects, { ...CONFIG, groupCalls: group }, 20)
    check(`shared entity${group ? ' grouped' : ''}: mutation (backyard strip in the show) writes those entities and warns nothing`,
      touchesBackyard(withBackyard) && /h6176_music_mode/.test(withBackyard) && !gen2.getWarnings().some(w => /not in the show/.test(w) && /Rig 2/.test(w)))
  }
  const twoLaneShared = new YamlGenerator().generateTwoLaneScripts(shared(false), sharedEffects, CONFIG, 20)
  check('shared entity two-lane: neither lane nor the coordinator writes the excluded entities', !touchesBackyard(twoLaneShared.fastScript + twoLaneShared.slowScript + twoLaneShared.coordinatorScript))
  const perLightShared = new YamlGenerator().generatePerLightScripts(shared(false), sharedEffects, CONFIG, 20)
  check('shared entity per-light: no script writes the excluded entities', !touchesBackyard(JSON.stringify(perLightShared)))
}

// ---------- 8. global effects (wipes) never reach a light that is not in the show ----------
{
  const wipe: GlobalEffect[] = [
    { id: 'g1', startTime: 2, endTime: 8, globalEffectType: GlobalEffectType.WipeLeft, affectsAllLights: true, spatialParameters: { speed: 5, fadeType: 'fade', color: { r: 0, g: 255, b: 0 }, brightness: 90 } },
    { id: 'g2', startTime: 10, endTime: 14, globalEffectType: GlobalEffectType.TopDown, affectsAllLights: true, spatialParameters: { speed: 5, fadeType: 'instant', color: { r: 0, g: 0, b: 255 }, brightness: 90 } },
  ]
  const CANVAS = { width: 800, height: 600 }
  const exportWith = (lights: Light[], group: boolean) => new YamlGenerator().generateScriptOnly(lights, [], { ...CONFIG, groupCalls: group }, 20, wipe, CANVAS)
  for (const group of [false, true]) {
    const withFlag = exportWith(excluded, group)
    const withoutLight = exportWith(withoutBackyard, group)
    const withLight = exportWith(included, group)
    check(`global effects${group ? ' grouped' : ''}: the wipes do drive the lights in the show (the fixture is meaningful)`, /light\.turn_on/.test(withoutLight) && withLight !== withoutLight)
    check(`global effects${group ? ' grouped' : ''}: the excluded strip is never touched and the export equals a rig without it`, !touchesBackyard(withFlag) && withFlag === withoutLight)
    check(`global effects${group ? ' grouped' : ''}: mutation (strip in the show) is caught`, touchesBackyard(withLight))
  }
  const twoLane = new YamlGenerator().generateTwoLaneScripts(excluded, [], CONFIG, 20, wipe, CANVAS)
  check('global effects two-lane: the excluded strip is not touched', !touchesBackyard(twoLane.fastScript + twoLane.slowScript))
}

console.log(`in-show checks: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
