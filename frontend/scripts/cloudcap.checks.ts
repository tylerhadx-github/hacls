/**
 * Checks for cloud (10 calls / sliding 60 s / device) and relay (1 toggle / 6 s / plug + turn-offs) budgets across
 * ALL planner generation paths, themes, densities (Sparse/Normal/Dense), premade on/off, and variations 1-3.
 *
 * Reproduces the Carol of the Bells non-premade Scene Choreography bug on the 10-light house rig (H6176 out of show)
 * when `C:\Windows\Temp\pulselock-s4\s3-carol.json` (or `$env:PULSE_ANALYSIS`) is present, and always runs a
 * deterministic synthetic suite (including a short-section stress song and cloud strip scenes / music modes).
 *
 * Run with `yarn check:cloudcap`. No network, no Home Assistant, no hardware.
 */
import fs from 'node:fs'
import path from 'node:path'
import { planShowDetailed, SCENE_CHOREOGRAPHY_THEME, shouldGroupCalls, isPaletteLockedShow } from '../src/services/planShow'
import {
  CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE,
  CLOUD_WINDOW_SECONDS,
  LOCKED_PLUG_MIN_SECONDS,
  choreograph,
  maxCallsInWindow,
} from '../src/services/sceneChoreographer'
import { enforceTransportBudgets, enforceTransportSpacing } from '../src/services/transportLimiter'
import { estimateCallsByTransport, evaluateCallEstimateWarning } from '../src/services/showCallEstimate'
import { DEFAULT_PULSE_LOCK_SETTINGS, type PulseLockSettings } from '../src/services/pulseLock'
import { deriveSections, labelSections, sectionsAreUsable, splitSectionsByPhrase, type ShowSection } from '../src/services/songStructure'
import type { EffectDensity } from '../src/services/effectDensity'
import {
  COLOR_THEMES,
  EffectType,
  GlobalEffectType,
  LightType,
  TRANSPORT_MIN_CUE_SPACING,
  getTransportType,
  type Effect,
  type GlobalEffect,
  type Light,
  type TimelinePoint,
} from '../src/types/models'
import type { PulseOnset } from '../src/services/pulseExtractor'

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) passed++
  else {
    failed++
    console.error(`FAIL ${name}${detail ? `: ${detail}` : ''}`)
  }
}

// ---------- 10-light house rig (exact match to the live Carol bug report) ----------
const goveeScenes = ['Twinkle', 'Candlelight', 'Snowflake', 'Energetic', 'Breathe', 'Crossing', 'Christmas']
const buildHouseRig = (withCloudStripEntities = false): Light[] => {
  const stripExtra = (i: number): Partial<Light> =>
    withCloudStripEntities
      ? {
          sceneEntityId: `light.strip_scene_${i}`,
          sceneEffects: goveeScenes,
          musicModeEntityId: `select.strip_music_${i}`,
          supportedMusicModes: ['Energic', 'Rhythm'],
        }
      : {}
  return [
    { id: 'h6176', name: 'H6176', entityId: 'light.h6176', type: LightType.GoveeStrip, position: { x: 40, y: 60 }, hasSegments: true, segmentCount: 10, supportedEffects: goveeScenes, inShow: false },
    { id: 'h6176-2', name: 'H6176 2', entityId: 'light.h6176_2', type: LightType.GoveeStrip, position: { x: 100, y: 60 }, hasSegments: true, segmentCount: 10, supportedEffects: goveeScenes, ...stripExtra(2) },
    { id: 'h6176-3', name: 'H6176 3', entityId: 'light.h6176_3', type: LightType.GoveeStrip, position: { x: 160, y: 60 }, hasSegments: true, segmentCount: 10, supportedEffects: goveeScenes, ...stripExtra(3) },
    { id: 'h6175', name: 'H6175', entityId: 'light.h6175', type: LightType.GoveeStrip, position: { x: 220, y: 60 }, hasSegments: true, segmentCount: 10, supportedEffects: goveeScenes, ...stripExtra(4) },
    { id: 'green-lamp', name: 'Green Lamp', entityId: 'light.green_lamp', type: LightType.LifxBulb, position: { x: 280, y: 80 }, supportedEffects: ['colorloop', 'pulse', 'morph', 'flame'] },
    { id: 'downstairs', name: 'Downstairs Light', entityId: 'light.downstairs_light', type: LightType.GoveeBulb, position: { x: 340, y: 80 }, supportedEffects: goveeScenes },
    { id: 'deer-lamp', name: 'Deer Lamp Light', entityId: 'light.deer_lamp_light', type: LightType.GoveeBulb, position: { x: 400, y: 80 }, supportedEffects: goveeScenes },
    { id: 'den-lamp', name: 'Den Lamp Light', entityId: 'light.den_lamp_light', type: LightType.GoveeBulb, position: { x: 460, y: 80 }, supportedEffects: goveeScenes },
    { id: 'switch-1', name: 'Switch 1', entityId: 'switch.switch_1', type: LightType.GeenioSocket, position: { x: 520, y: 120 } },
    { id: 'switch-2', name: 'Switch 2', entityId: 'switch.switch_2', type: LightType.GeenioSocket, position: { x: 580, y: 120 } },
  ]
}

const houseRig = buildHouseRig(false)
const houseRigWithCloudStrips = buildHouseRig(true)

// Sanity: verify transports match getTransportType classification
check('rig: 3 cloud_iot bulbs, 2 relay_switch plugs, 4 in-show local_lan lights, 1 excluded strip', (() => {
  const inShow = houseRig.filter(l => l.inShow !== false)
  const cloud = inShow.filter(l => getTransportType(l) === 'cloud_iot')
  const relay = inShow.filter(l => getTransportType(l) === 'relay_switch')
  const lan = inShow.filter(l => getTransportType(l) === 'local_lan')
  return houseRig.length === 10 && inShow.length === 9 && cloud.length === 3 && relay.length === 2 && lan.length === 4
})())

interface SongFixture {
  name: string
  duration: number
  bpm: number
  timeline: TimelinePoint[]
  sections: ShowSection[]
  onsets?: PulseOnset[]
}

const loadCarolFixture = (): SongFixture | null => {
  const candidates = [process.env.PULSE_ANALYSIS, 'C:\\Windows\\Temp\\pulselock-s4\\s3-carol.json'].filter(Boolean) as string[]
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue
    const analysis = JSON.parse(fs.readFileSync(file, 'utf8'))
    const { duration, bpm, timeline, onsets } = analysis
    const detected = ((analysis.sections ?? []) as Array<{ startTime: number; endTime: number; sectionType: string }>)
      .filter(s => s.endTime > s.startTime)
      .sort((a, b) => a.startTime - b.startTime)
      .map(s => ({ startTime: s.startTime, endTime: s.endTime, sectionType: s.sectionType }))
    const sections = sectionsAreUsable(detected, duration)
      ? labelSections(timeline, splitSectionsByPhrase(detected, timeline, bpm, duration))
      : labelSections(timeline, splitSectionsByPhrase(deriveSections(timeline, duration), timeline, bpm, duration))
    return { name: `Carol (${file})`, duration, bpm, timeline, sections, onsets }
  }
  return null
}

const buildSyntheticSong = (duration: number, bpm: number, sectionLengthSec: number): SongFixture => {
  const beatLen = 60 / bpm
  const step = 0.05
  const timeline: TimelinePoint[] = []
  const onsets: PulseOnset[] = []
  const count = Math.max(2, Math.round(duration / sectionLengthSec))
  const sections: ShowSection[] = Array.from({ length: count }, (_, i) => ({
    startTime: (i * duration) / count,
    endTime: ((i + 1) * duration) / count,
    sectionType: i % 3 === 2 ? 'chorus' : i % 3 === 1 ? 'verse' : 'intro',
    groupId: i % 3,
    label: i % 3 === 2 ? 'Chorus' : i % 3 === 1 ? 'Verse' : 'Intro',
  }))
  for (let i = 0; i * step <= duration; i++) {
    const time = Math.round(i * step * 1000) / 1000
    const secIdx = Math.min(count - 1, Math.floor((time / duration) * count))
    const tier = secIdx % 3
    const level = tier === 2 ? 95 : tier === 1 ? 65 : 28
    const sinceBeat = time % beatLen
    const beat = sinceBeat < step
    timeline.push({ time, beat, bass: level * 0.7, mid: level * 0.8, high: level * 0.5, volume: level })
    if (beat) onsets.push({ time, strength: level, pitchHz: 220, bassStrength: level, midStrength: level, highStrength: level * 0.6 })
  }
  return { name: `Synthetic ${duration}s (${count}x${sectionLengthSec}s)`, duration, bpm, timeline, sections, onsets }
}

const carol = loadCarolFixture()
const syntheticOstinato = buildSyntheticSong(133, 152, 16)
const syntheticShort = buildSyntheticSong(90, 152, 6) // 15 short 6-second sections: stress-tests sliding 60 s cap

const sceneTheme = COLOR_THEMES.find(t => t.name === SCENE_CHOREOGRAPHY_THEME)!
const rainbowTheme = COLOR_THEMES.find(t => t.name === 'Rainbow')!
const adventTheme = COLOR_THEMES.find(t => t.name === 'Advent')!

const PULSE_ON: PulseLockSettings = { ...DEFAULT_PULSE_LOCK_SETTINGS, enabled: true, scope: 'all' }

interface ScenarioResult {
  effects: Effect[]
  breakdown: ReturnType<typeof estimateCallsByTransport>
  assessment: ReturnType<typeof evaluateCallEstimateWarning>
  worstCloudExported60s: number
  worstCloudCue60s: number
  worstCloudEntity: string
  minCloudGap: number
  relayCalls: number
  relayLimit: number
  localLanCues: number
}

const evaluateScenario = (
  song: SongFixture,
  rig: Light[],
  opts: {
    theme: { name: string; colors: { r: number; g: number; b: number }[] }
    density: EffectDensity
    premade: boolean
    variation: number
    allowDeviceEffects: boolean
    pulseLock?: PulseLockSettings
    twoLane?: boolean
  },
): ScenarioResult => {
  let id = 0
  const planned = planShowDetailed({
    lights: rig,
    timeline: song.timeline,
    sections: song.sections,
    bpm: song.bpm,
    duration: song.duration,
    theme: opts.theme,
    density: opts.density,
    premade: opts.premade,
    variation: opts.variation,
    allowDeviceEffects: opts.allowDeviceEffects,
    pulseLock: opts.pulseLock,
    onsets: song.onsets,
    newId: () => `cc_${++id}`,
  })
  const twoLane = opts.twoLane ?? false
  const groupCalls = twoLane || shouldGroupCalls({ theme: opts.theme, effects: planned.effects })
  const breakdown = estimateCallsByTransport(planned.effects, rig, song.duration, undefined, undefined, { groupCalls, twoLane })
  const assessment = evaluateCallEstimateWarning({
    breakdown,
    lights: rig,
    duration: song.duration,
    density: opts.density,
    paletteLocked: isPaletteLockedShow(opts.theme, opts.allowDeviceEffects),
    highCeiling: opts.pulseLock?.highCeiling ?? false,
  })

  let worstCloudExported60s = 0
  let worstCloudEntity = ''
  for (const [entity, times] of Object.entries(breakdown.cloudTimesByEntity ?? {})) {
    const peak = maxCallsInWindow(times, CLOUD_WINDOW_SECONDS)
    if (peak > worstCloudExported60s) {
      worstCloudExported60s = peak
      worstCloudEntity = entity
    }
  }

  let worstCloudCue60s = 0
  let minCloudGap = Infinity
  for (const light of rig.filter(l => l.inShow !== false && getTransportType(l) === 'cloud_iot')) {
    const starts = planned.effects.filter(e => e.lightId === light.id).map(e => e.startTime).sort((a, b) => a - b)
    worstCloudCue60s = Math.max(worstCloudCue60s, maxCallsInWindow(starts, CLOUD_WINDOW_SECONDS))
    for (let i = 1; i < starts.length; i++) minCloudGap = Math.min(minCloudGap, starts[i] - starts[i - 1])
  }
  const lanIds = new Set(rig.filter(l => l.inShow !== false && getTransportType(l) === 'local_lan').map(l => l.id))
  const localLanCues = planned.effects.filter(e => lanIds.has(e.lightId)).length

  return {
    effects: planned.effects,
    breakdown,
    assessment,
    worstCloudExported60s,
    worstCloudCue60s,
    worstCloudEntity,
    minCloudGap,
    relayCalls: breakdown.relay,
    relayLimit: assessment.limits.relay,
    localLanCues,
  }
}

const assertWithinBudgets = (label: string, r: ScenarioResult) => {
  check(
    `${label}: exported cloud calls <= ${CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE}/60s/entity`,
    r.worstCloudExported60s <= CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE,
    `peak ${r.worstCloudExported60s} on ${r.worstCloudEntity} (cloud total ${r.breakdown.cloud})`,
  )
  check(
    `${label}: scheduled cloud cues <= ${CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE}/60s/device`,
    r.worstCloudCue60s <= CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE,
    `peak ${r.worstCloudCue60s} cues/60s`,
  )
  check(
    `${label}: cloud spacing >= ${TRANSPORT_MIN_CUE_SPACING.cloud_iot}s`,
    r.minCloudGap >= TRANSPORT_MIN_CUE_SPACING.cloud_iot - 1e-6,
    `minGap=${r.minCloudGap.toFixed(3)}s`,
  )
  check(
    `${label}: relay calls <= per-song budget`,
    r.relayCalls <= r.relayLimit,
    `relay ${r.relayCalls} > limit ${r.relayLimit}`,
  )
  const cloudOrRelayWarn = r.assessment.reasons.filter(x => x.startsWith('cloud calls') || x.startsWith('relay calls'))
  check(`${label}: no cloud/relay warning in evaluateCallEstimateWarning`, cloudOrRelayWarn.length === 0, cloudOrRelayWarn.join('; '))
}

// ---------- 1. Live bug reproduction on Carol of the Bells ----------
if (carol) {
  console.log(`\nLoaded Carol fixture: ${carol.duration.toFixed(1)}s, ${carol.bpm} BPM, ${carol.sections.length} sections`)
  const repro = evaluateScenario(carol, houseRig, {
    theme: sceneTheme,
    density: 'normal',
    premade: false,
    variation: 1,
    allowDeviceEffects: false,
    pulseLock: PULSE_ON,
  })
  console.log(
    `Carol Scene Choreography (normal, premade=false, pulse=all): total=${repro.breakdown.total} (localFast=${repro.breakdown.localFast}, localSlow=${repro.breakdown.localSlow}, cloud=${repro.breakdown.cloud}, relay=${repro.breakdown.relay}/${repro.relayLimit}), worstCloudExported60s=${repro.worstCloudExported60s} (${repro.worstCloudEntity}), worstCloudCue60s=${repro.worstCloudCue60s}, localLanCues=${repro.localLanCues}`,
  )
  if (repro.assessment.warningText) console.log(`  warning: ${repro.assessment.warningText}`)
  assertWithinBudgets('Carol Scene Choreography normal premade=false pulse=all', repro)
  // Local-LAN reactivity must remain alive (strips + LIFX must still get their per-bar/per-beat + pulse cues)
  check('Carol Scene Choreography premade=false keeps local-LAN reactivity (>= 150 LAN cues)', repro.localLanCues >= 150, `localLanCues=${repro.localLanCues}`)

  const premadeOn = evaluateScenario(carol, houseRig, {
    theme: sceneTheme,
    density: 'normal',
    premade: true,
    variation: 1,
    allowDeviceEffects: false,
    pulseLock: PULSE_ON,
  })
  console.log(
    `Carol Scene Choreography (normal, premade=true,  pulse=all): total=${premadeOn.breakdown.total} (cloud=${premadeOn.breakdown.cloud}, relay=${premadeOn.breakdown.relay}/${premadeOn.relayLimit}), worstCloudExported60s=${premadeOn.worstCloudExported60s}, worstCloudCue60s=${premadeOn.worstCloudCue60s}, localLanCues=${premadeOn.localLanCues}`,
  )
  assertWithinBudgets('Carol Scene Choreography normal premade=true pulse=all', premadeOn)

  // Sweep densities x premade x variations on Carol
  for (const density of ['sparse', 'normal', 'dense'] as EffectDensity[]) {
    for (const premade of [false, true]) {
      for (const variation of [1, 2, 3]) {
        const r = evaluateScenario(carol, houseRig, {
          theme: sceneTheme,
          density,
          premade,
          variation,
          allowDeviceEffects: false,
          pulseLock: PULSE_ON,
        })
        assertWithinBudgets(`Carol Scene d=${density} p=${premade} v=${variation}`, r)
      }
    }
  }

  // Two-lane mode check on Carol
  const twoLaneRepro = evaluateScenario(carol, houseRig, {
    theme: sceneTheme,
    density: 'normal',
    premade: false,
    variation: 1,
    allowDeviceEffects: false,
    pulseLock: PULSE_ON,
    twoLane: true,
  })
  assertWithinBudgets('Carol Scene normal premade=false two-lane', twoLaneRepro)
} else {
  console.log('Carol fixture not present on disk; running synthetic checks only')
}

// ---------- 2. All generation paths & themes on synthetic songs (always runs) ----------
for (const song of [syntheticOstinato, syntheticShort]) {
  for (const [rigName, rig] of [
    ['house', houseRig],
    ['house+cloudStrips', houseRigWithCloudStrips],
  ] as const) {
    const cases: Array<{
      name: string
      theme: { name: string; colors: { r: number; g: number; b: number }[] }
      density: EffectDensity
      premade: boolean
      variation: number
      allowDeviceEffects: boolean
      pulseLock?: PulseLockSettings
    }> = [
      { name: 'Scene premade=false sparse v1', theme: sceneTheme, density: 'sparse', premade: false, variation: 1, allowDeviceEffects: false },
      { name: 'Scene premade=false normal v2 pulse', theme: sceneTheme, density: 'normal', premade: false, variation: 2, allowDeviceEffects: false, pulseLock: PULSE_ON },
      { name: 'Scene premade=false dense v3 pulse', theme: sceneTheme, density: 'dense', premade: false, variation: 3, allowDeviceEffects: false, pulseLock: PULSE_ON },
      { name: 'Scene premade=true normal v1 pulse', theme: sceneTheme, density: 'normal', premade: true, variation: 1, allowDeviceEffects: false, pulseLock: PULSE_ON },
      { name: 'Rainbow (multicolor non-locked) dense v2', theme: rainbowTheme, density: 'dense', premade: true, variation: 2, allowDeviceEffects: false, pulseLock: PULSE_ON },
      { name: 'Advent allowDeviceEffects=true normal v3', theme: adventTheme, density: 'normal', premade: true, variation: 3, allowDeviceEffects: true, pulseLock: PULSE_ON },
      { name: 'Advent locked normal v1 pulse', theme: adventTheme, density: 'normal', premade: true, variation: 1, allowDeviceEffects: false, pulseLock: PULSE_ON },
    ]
    for (const c of cases) {
      const r = evaluateScenario(song, rig, c)
      assertWithinBudgets(`${song.name} [${rigName}] ${c.name}`, r)
    }
  }
}

// ---------- 3. Direct choreograph() non-locked path: cloud bulbs & plugs stay capped ----------
{
  const raw = choreograph({
    lights: houseRig.filter(l => l.inShow !== false),
    timeline: syntheticShort.timeline,
    sections: syntheticShort.sections,
    bpm: syntheticShort.bpm,
    duration: syntheticShort.duration,
    palette: sceneTheme.colors,
    premade: false,
    paletteLocked: false,
    variation: 1,
  })
  const cloudIds = houseRig.filter(l => l.inShow !== false && getTransportType(l) === 'cloud_iot').map(l => l.id)
  for (const id of cloudIds) {
    const starts = raw.filter(e => e.lightId === id).map(e => e.startTime).sort((a, b) => a - b)
    const events = [...starts, syntheticShort.duration]
    if (starts.length === 0 || starts[0] >= TRANSPORT_MIN_CUE_SPACING.cloud_iot) events.unshift(0)
    const peak = maxCallsInWindow(events, CLOUD_WINDOW_SECONDS)
    check(`direct choreograph non-locked cloud ${id} <= ${CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE}/60s (incl. turn-offs)`, peak <= CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE, `peak=${peak}`)
  }
  const plugIds = houseRig.filter(l => l.inShow !== false && getTransportType(l) === 'relay_switch').map(l => l.id)
  const maxPlugCues = Math.floor(syntheticShort.duration / LOCKED_PLUG_MIN_SECONDS)
  for (const id of plugIds) {
    const starts = raw.filter(e => e.lightId === id).map(e => e.startTime).sort((a, b) => a - b)
    const minGap = starts.slice(1).reduce((m, t, i) => Math.min(m, t - starts[i]), Infinity)
    check(`direct choreograph non-locked plug ${id} <= ${maxPlugCues} cues and gap >= ${LOCKED_PLUG_MIN_SECONDS}s`, starts.length <= maxPlugCues && minGap >= LOCKED_PLUG_MIN_SECONDS - 1e-6, `count=${starts.length}/${maxPlugCues}, minGap=${minGap.toFixed(2)}s`)
  }
}

// ---------- 4. enforceTransportBudgets (legacy Dynamic / Beat Blink / native safety net) ----------
{
  const dur = 120
  const denseLegacy: Effect[] = []
  let k = 0
  // Emit a cue every 1.0 s on a local strip, a cloud bulb, a cloud-scene strip, and a relay plug
  for (let t = 0; t < dur; t += 1) {
    denseLegacy.push({
      id: `leg_${++k}`,
      lightId: 'h6176-2',
      startTime: t,
      endTime: t + 0.8,
      type: 'color' as Effect['type'],
      parameters: { color: { r: 255, g: 0, b: 0 }, brightness: 90 },
    })
    denseLegacy.push({
      id: `leg_${++k}`,
      lightId: 'den-lamp',
      startTime: t,
      endTime: t + 0.8,
      type: 'color' as Effect['type'],
      parameters: { color: { r: 0, g: 200, b: 0 }, brightness: 90 },
    })
    denseLegacy.push({
      id: `leg_${++k}`,
      lightId: 'h6176-3',
      startTime: t,
      endTime: t + 0.8,
      type: 'color' as Effect['type'],
      parameters: { color: { r: 0, g: 0, b: 255 }, brightness: 90, nativeEffectName: 'Twinkle' },
    })
    denseLegacy.push({
      id: `leg_${++k}`,
      lightId: 'switch-1',
      startTime: t,
      endTime: t + 0.8,
      type: 'on_off' as Effect['type'],
      parameters: { state: t % 2 === 0 },
    })
  }
  const rig = houseRigWithCloudStrips.filter(l => l.inShow !== false)
  const capped = enforceTransportBudgets(enforceTransportSpacing(denseLegacy, rig), rig, dur)
  const lanBefore = denseLegacy.filter(e => e.lightId === 'h6176-2').length
  const lanAfter = capped.filter(e => e.lightId === 'h6176-2').length
  check('enforceTransportBudgets leaves local_lan strip cues untouched', lanBefore === lanAfter && lanAfter === 120, `${lanAfter}/${lanBefore}`)

  const breakdown = estimateCallsByTransport(capped, rig, dur, undefined, undefined, { groupCalls: false, twoLane: false })
  const assessment = evaluateCallEstimateWarning({ breakdown, lights: rig, duration: dur, density: 'normal', paletteLocked: false })
  const worstCloud = Math.max(0, ...Object.values(breakdown.cloudTimesByEntity ?? {}).map(times => maxCallsInWindow(times, CLOUD_WINDOW_SECONDS)))
  check('enforceTransportBudgets caps legacy cloud_iot and sceneEntityId <= 10/60s', worstCloud <= CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE, `worst=${worstCloud}`)
  check('enforceTransportBudgets caps legacy relay <= per-song limit', breakdown.relay <= assessment.limits.relay, `relay=${breakdown.relay}/${assessment.limits.relay}`)
  // Downgraded strip scene cues remain local colour cues so the strip stays lit
  const strip3Total = capped.filter(e => e.lightId === 'h6176-3').length
  const strip3Scenes = capped.filter(e => e.lightId === 'h6176-3' && !!e.parameters.nativeEffectName).length
  check('enforceTransportBudgets downgrades excess cloud strip scenes to local colour cues', strip3Total > strip3Scenes && strip3Scenes > 0, `total=${strip3Total}, scenes=${strip3Scenes}`)
}

// ---------- 5. BLOCKING 2: per-physical-device cloud pooling (strip scene+musicMode, 2-call cloud bulb, showCallEstimate) ----------
{
  const dur = 60
  const comboStrip: Light = {
    id: 'combo-strip',
    name: 'Combo Strip',
    entityId: 'light.h6176_2',
    type: LightType.GoveeStrip,
    position: { x: 100, y: 60 },
    hasSegments: true,
    segmentCount: 10,
    sceneEntityId: 'light.roof_strip_scene',
    sceneEffects: goveeScenes,
    musicModeEntityId: 'select.roof_strip_music',
    supportedMusicModes: ['Energic', 'Rhythm'],
  }
  // Alternating scene and music-mode cues every 3.5 s (8 scenes + 8 music modes = 16 cloud calls on ONE physical strip)
  const alternating: Effect[] = Array.from({ length: 16 }, (_, i) => ({
    id: `combo_${i}`,
    lightId: comboStrip.id,
    startTime: i * 3.5,
    endTime: i * 3.5 + 3.4,
    type: EffectType.Color,
    parameters: i % 2 === 0
      ? { color: { r: 255, g: 0, b: 0 }, brightness: 90, nativeEffectName: 'Twinkle' }
      : { color: { r: 0, g: 200, b: 0 }, brightness: 90, goveeMusicMode: 'Energic' },
  }))
  // Without pooling, each entity has 8 calls (<= 10), so evaluateCallEstimateWarning MUST pool them per physical device and warn!
  const uncappedBreakdown = estimateCallsByTransport(alternating, [comboStrip], dur, undefined, undefined, { groupCalls: false })
  const uncappedWarn = evaluateCallEstimateWarning({ breakdown: uncappedBreakdown, lights: [comboStrip], duration: dur, density: 'normal', paletteLocked: false })
  check(
    'B2: showCallEstimate pools sceneEntityId + musicModeEntityId per physical device and warns when combined > 10/60s',
    uncappedWarn.warn && uncappedWarn.reasons.some(r => /cloud calls on/.test(r) && /16 within 60 s/.test(r)),
    uncappedWarn.warningText,
  )
  // After enforceTransportBudgets, combined cloud cues on the strip must be >= 7 s apart and <= 10/60s, with downgraded cues kept as local color
  const cappedCombo = enforceTransportBudgets(alternating, [comboStrip], dur)
  const comboBreakdown = estimateCallsByTransport(cappedCombo, [comboStrip], dur, undefined, undefined, { groupCalls: false })
  const comboTimes = Object.values(comboBreakdown.cloudTimesByEntity ?? {}).flat().sort((a, b) => a - b)
  const comboMinGap = comboTimes.slice(1).reduce((m, t, i) => Math.min(m, t - comboTimes[i]), Infinity)
  const comboWarn = evaluateCallEstimateWarning({ breakdown: comboBreakdown, lights: [comboStrip], duration: dur, density: 'normal', paletteLocked: false })
  check(
    'B2: enforceTransportBudgets pools sceneEntityId + musicModeEntityId (>= 7s gap, <= 10/60s combined)',
    maxCallsInWindow(comboTimes, CLOUD_WINDOW_SECONDS) <= CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE && comboMinGap >= 7 - 1e-6 && !comboWarn.warn,
    `peak=${maxCallsInWindow(comboTimes)}, minGap=${comboMinGap.toFixed(2)}s, warn=${comboWarn.warningText}`,
  )
  check('B2: downgraded strip cloud cues stay as local colour cues (all 16 cues kept)', cappedCombo.length === 16, `kept=${cappedCombo.length}`)

  // Music-mode burst alone on a strip (12 calls in 60 s)
  const mmBurst: Effect[] = Array.from({ length: 12 }, (_, i) => ({
    id: `mm_${i}`,
    lightId: comboStrip.id,
    startTime: i * 4.5,
    endTime: i * 4.5 + 4.4,
    type: EffectType.Color,
    parameters: { color: { r: 255, g: 215, b: 0 }, brightness: 90, goveeMusicMode: 'Rhythm' },
  }))
  const cappedMm = enforceTransportBudgets(mmBurst, [comboStrip], dur)
  const mmBreakdown = estimateCallsByTransport(cappedMm, [comboStrip], dur, undefined, undefined, { groupCalls: false })
  const mmTimes = Object.values(mmBreakdown.cloudTimesByEntity ?? {}).flat().sort((a, b) => a - b)
  check(
    'B2: music-mode burst on a strip is capped <= 10/60s and >= 7s apart',
    maxCallsInWindow(mmTimes, CLOUD_WINDOW_SECONDS) <= CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE && mmTimes.length <= 9,
    `count=${mmTimes.length}, peak=${maxCallsInWindow(mmTimes)}`,
  )

  // Cloud_iot Govee bulb with goveeMusicMode + select.* musicModeEntityId emits 2 cloud calls per cue (turn_on + select_option)
  const mmBulb: Light = {
    id: 'mm-bulb',
    name: 'Cloud Music Bulb',
    entityId: 'light.den_lamp_light',
    type: LightType.GoveeBulb,
    position: { x: 300, y: 80 },
    musicModeEntityId: 'select.den_lamp_music_mode',
    supportedMusicModes: ['Energic', 'Rhythm'],
  }
  const bulbMmCues: Effect[] = Array.from({ length: 6 }, (_, i) => ({
    id: `bmm_${i}`,
    lightId: mmBulb.id,
    startTime: 2 + i * 8,
    endTime: 2 + i * 8 + 7,
    type: EffectType.Color,
    parameters: { color: { r: 138, g: 43, b: 226 }, brightness: 90, goveeMusicMode: i % 2 === 0 ? 'Energic' : 'Rhythm' },
  }))
  // 6 cues x 2 calls + start turn-off (at 0) + end turn-off = 14 cloud calls on ONE physical bulb
  const uncappedBulbBd = estimateCallsByTransport(bulbMmCues, [mmBulb], dur, undefined, undefined, { groupCalls: false })
  const uncappedBulbWarn = evaluateCallEstimateWarning({ breakdown: uncappedBulbBd, lights: [mmBulb], duration: dur, density: 'normal', paletteLocked: false })
  check(
    'B2: showCallEstimate pools cloud_iot bulb entityId + select musicModeEntityId and warns on 2-call music-mode burst',
    uncappedBulbWarn.warn && /cloud calls on/.test(uncappedBulbWarn.warningText),
    uncappedBulbWarn.warningText,
  )
  const cappedBulbMm = enforceTransportBudgets(bulbMmCues, [mmBulb], dur)
  const cappedBulbBd = estimateCallsByTransport(cappedBulbMm, [mmBulb], dur, undefined, undefined, { groupCalls: false })
  const bulbPooledTimes = Object.values(cappedBulbBd.cloudTimesByEntity ?? {}).flat().sort((a, b) => a - b)
  const cappedBulbWarn = evaluateCallEstimateWarning({ breakdown: cappedBulbBd, lights: [mmBulb], duration: dur, density: 'normal', paletteLocked: false })
  check(
    'B2: enforceTransportBudgets counts 2 calls per cloud_iot goveeMusicMode cue and caps combined device calls <= 10/60s',
    maxCallsInWindow(bulbPooledTimes, CLOUD_WINDOW_SECONDS) <= CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE && !cappedBulbWarn.warn,
    `peak=${maxCallsInWindow(bulbPooledTimes)}, warn=${cappedBulbWarn.warningText}`,
  )
}

// ---------- 6. IMPORTANT 4: exact 60 s window boundaries (first cue >= 2.0 s, last cue end < duration) ----------
{
  const bulb: Light = { id: 'edge-bulb', name: 'Edge Bulb', entityId: 'light.edge_bulb', type: LightType.GoveeBulb, position: { x: 10, y: 10 } }
  // 9 cues starting at t = 2.0 s, ending at 52.0 s inside a 120 s song:
  // YamlGenerator emits start turn-off at 0 (first cue >= 2.0 s) and end turn-off at min(52, 120) = 52 s!
  // That would be 1 (start) + 9 (cues) + 1 (end) = 11 calls in [0, 52] (< 60 s) unless BOTH unshift(0) AND effectiveEnd are counted!
  const nineCues: Effect[] = Array.from({ length: 9 }, (_, i) => ({
    id: `edge_${i}`,
    lightId: bulb.id,
    startTime: 2 + i * 5.5,
    endTime: 2 + i * 5.5 + 5.0,
    type: EffectType.Color,
    parameters: { color: i % 2 === 0 ? { r: 255, g: 0, b: 0 } : { r: 0, g: 0, b: 255 }, brightness: 95 },
  }))
  const capped = enforceTransportBudgets(nineCues, [bulb], 120)
  const bd = estimateCallsByTransport(capped, [bulb], 120, undefined, undefined, { groupCalls: false })
  const times = bd.cloudTimesByEntity?.['light.edge_bulb'] ?? []
  check(
    'I4: first cue >= 2.0 s + last cue end (52 s) < duration (120 s) stays <= 10/60s in exported YAML',
    maxCallsInWindow(times, CLOUD_WINDOW_SECONDS) <= CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE && capped.length === 8,
    `kept=${capped.length}, exportedPeak=${maxCallsInWindow(times)}, times=${JSON.stringify(times)}`,
  )

  // Start-turn-off boundary: 10 cues from t = 2.0 s to t = 56.0 s inside a 120 s song with another light extending to 120 s
  // (so end turn-off is at 120 s, outside [0, 60)). Only start turn-off at 0 pushes [0, 60) from 10 to 11!
  const anchorLan: Light = { id: 'anchor-lan', name: 'Anchor', entityId: 'light.h6176_2', type: LightType.GoveeStrip, position: { x: 0, y: 0 } }
  const tenWithStartOff: Effect[] = [
    ...Array.from({ length: 10 }, (_, i) => ({
      id: `st_${i}`,
      lightId: bulb.id,
      startTime: 2 + i * 5.5,
      endTime: 2 + i * 5.5 + 5.0,
      type: EffectType.Color,
      parameters: { color: i % 2 === 0 ? { r: 255, g: 0, b: 0 } : { r: 0, g: 255, b: 0 }, brightness: 95 },
    })),
    { id: 'anchor_end', lightId: anchorLan.id, startTime: 110, endTime: 120, type: EffectType.Color, parameters: { color: { r: 255, g: 255, b: 255 }, brightness: 80 } },
  ]
  const cappedStartOff = enforceTransportBudgets(tenWithStartOff, [bulb, anchorLan], 120)
  const bdStartOff = estimateCallsByTransport(cappedStartOff, [bulb, anchorLan], 120, undefined, undefined, { groupCalls: false })
  const startOffTimes = bdStartOff.cloudTimesByEntity?.['light.edge_bulb'] ?? []
  check(
    'I4: start turn-off at t=0 (when first cue >= 2.0 s) is counted so exported YAML stays <= 10/60s',
    maxCallsInWindow(startOffTimes, CLOUD_WINDOW_SECONDS) <= CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE && cappedStartOff.filter(e => e.lightId === bulb.id).length === 9,
    `kept=${cappedStartOff.filter(e => e.lightId === bulb.id).length}, exportedPeak=${maxCallsInWindow(startOffTimes)}`,
  )
}

// ---------- 7. IMPORTANT 3, 5(b), SUGGESTION 12, determinism & Math.random trap ----------
{
  // Determinism & Math.random trap on non-locked premade=false path
  const realRandom = Math.random
  Math.random = () => { throw new Error('Math.random called in non-locked planner') }
  try {
    const a = evaluateScenario(syntheticShort, houseRigWithCloudStrips, { theme: sceneTheme, density: 'normal', premade: false, variation: 2, allowDeviceEffects: false, pulseLock: PULSE_ON })
    const b = evaluateScenario(syntheticShort, houseRigWithCloudStrips, { theme: sceneTheme, density: 'normal', premade: false, variation: 2, allowDeviceEffects: false, pulseLock: PULSE_ON })
    check('determinism: non-locked premade=false is byte-identical across runs and never calls Math.random', JSON.stringify(a.effects) === JSON.stringify(b.effects) && a.effects.length > 0)
  } catch (err) {
    check('determinism: no Math.random in non-locked planner', false, String(err))
  } finally {
    Math.random = realRandom
  }

  // IMPORTANT 3: non-locked template replay with a slightly longer repeat (1.1x) must NOT emit a fractional tail loop
  const repeatSong = buildSyntheticSong(45, 120, 15)
  // Section 0: 0..10 (group 0), Section 1: 10..20 (group 1), Section 2: 20..31.5 (group 0, 1.15x longer than section 0)
  const unequalSections: ShowSection[] = [
    { startTime: 0, endTime: 10, sectionType: 'verse', groupId: 0, label: 'Verse' },
    { startTime: 10, endTime: 20, sectionType: 'chorus', groupId: 1, label: 'Chorus' },
    { startTime: 20, endTime: 31.5, sectionType: 'verse', groupId: 0, label: 'Verse' },
  ]
  const rawUnequal = choreograph({
    lights: houseRig.filter(l => l.inShow !== false),
    timeline: repeatSong.timeline.filter(p => p.time <= 31.5),
    sections: unequalSections,
    bpm: 120,
    duration: 31.5,
    palette: sceneTheme.colors,
    premade: true,
    paletteLocked: false,
    variation: 1,
  })
  const denInRepeat = rawUnequal.filter(e => e.lightId === 'den-lamp' && e.startTime >= 20 - 0.01 && e.startTime < 31.5)
  check('I3: non-locked template replay (1.15x repeat) holds to end instead of spawning a fractional tail loop', denInRepeat.length === 1 && denInRepeat[0].endTime >= 31.4, `cues=${denInRepeat.length}, end=${denInRepeat[0]?.endTime}`)

  // IMPORTANT 5(b): buildLocked on short user-edited sections (< 6 s, e.g. 3 s sections) must enforce 6 s relay cap
  const microSong = buildSyntheticSong(60, 152, 3) // twenty 3-second sections
  const lockedMicro = evaluateScenario(microSong, houseRig, {
    theme: adventTheme,
    density: 'normal',
    premade: true,
    variation: 1,
    allowDeviceEffects: false,
    pulseLock: PULSE_ON,
  })
  assertWithinBudgets('I5b: Advent locked on 3s short sections', lockedMicro)

  // SUGGESTION 12: relay thinning must alternate ON/OFF instead of leaving plugs stuck ON for the whole song
  const plug: Light = { id: 'p1', name: 'Plug 1', entityId: 'switch.switch_1', type: LightType.GeenioSocket, position: { x: 0, y: 0 } }
  // Rapid 1 s ON / 1 s OFF toggles (like Dynamic): ON at 0, 2, 4, 6, 8... OFF at 1, 3, 5, 7, 9...
  // Without same-state deduping, keeping t=0 (ON) then t=6 (ON) then t=12 (ON) would leave the plug stuck ON forever!
  const rapidPlug: Effect[] = Array.from({ length: 30 }, (_, i) => ({
    id: `rp_${i}`,
    lightId: plug.id,
    startTime: i,
    endTime: i + 0.9,
    type: EffectType.OnOff,
    parameters: { state: i % 2 === 0 },
  }))
  const thinnedPlug = enforceTransportBudgets(rapidPlug, [plug], 30)
  const states = thinnedPlug.map(e => e.parameters.state)
  check(
    'S12: relay thinning alternates ON/OFF instead of getting stuck ON',
    states.includes(true) && states.includes(false) && states.every((s, i) => i === 0 || s !== states[i - 1]),
    `states=${JSON.stringify(states)}`,
  )
}

// ---------- 8. IMPORTANT 5(a) globalEffects export & IMPORTANT 6 non-locked Pulse Lock warning & store wiring ----------
{
  const dur = 120
  const rig = houseRig.filter(l => l.inShow !== false)
  const globalEffects: GlobalEffect[] = [
    {
      id: 'g1',
      startTime: 10,
      endTime: 30,
      globalEffectType: GlobalEffectType.TopDown,
      affectsAllLights: false,
      lightTypeFilter: [LightType.LifxBulb, LightType.GoveeStrip, LightType.GoveeStripWhite],
      spatialParameters: { speed: 6, fadeType: 'fade', color: { r: 255, g: 0, b: 0 }, brightness: 100 },
    },
    {
      id: 'g2',
      startTime: 40,
      endTime: 65,
      globalEffectType: GlobalEffectType.WipeLeft,
      affectsAllLights: false,
      lightTypeFilter: [LightType.LifxBulb, LightType.GoveeStrip, LightType.GoveeStripWhite],
      spatialParameters: { speed: 7, fadeType: 'fade', color: { r: 0, g: 200, b: 0 }, brightness: 100 },
    },
  ]
  const bdGlobal = estimateCallsByTransport([], rig, dur, globalEffects, { width: 800, height: 400 }, { groupCalls: false })
  const warnGlobal = evaluateCallEstimateWarning({ breakdown: bdGlobal, lights: rig, duration: dur, density: 'normal', paletteLocked: false })
  check(
    'I5a: globalEffects filtered to local LAN light types emit no cloud/relay bursts (cloud <= 6 turn-offs, relay <= 4 turn-offs)',
    bdGlobal.cloud <= 6 && bdGlobal.relay <= 4 && !warnGlobal.reasons.some(r => /^(cloud|relay) calls/.test(r)),
    `cloud=${bdGlobal.cloud}, relay=${bdGlobal.relay}, local=${bdGlobal.localFast + bdGlobal.localSlow}`,
  )

  // IMPORTANT 6: non-locked theme with pulseLockEnabled evaluates local calls against shared Pulse Lock ceiling (not 300)
  const nonLockedPulseBd = { localFast: 400, localSlow: 50, cloud: 12, relay: 10, coordinator: 2, total: 474 }
  const warnPulseOk = evaluateCallEstimateWarning({
    breakdown: nonLockedPulseBd,
    lights: rig,
    duration: 133,
    density: 'normal',
    paletteLocked: false,
    pulseLockEnabled: true,
    premade: true,
  })
  check('I6: non-locked theme with pulseLockEnabled=true does not warn at 474 calls when under shared ceiling', !warnPulseOk.warn, warnPulseOk.warningText)
  const warnPulseOver = evaluateCallEstimateWarning({
    breakdown: { ...nonLockedPulseBd, localFast: 2000, total: 2074 },
    lights: rig,
    duration: 133,
    density: 'normal',
    paletteLocked: false,
    pulseLockEnabled: true,
    premade: true,
  })
  check(
    'I6: non-locked theme with pulseLockEnabled=true warns with Pulse Lock budget wording when local exceeds ceiling',
    warnPulseOver.warn && /Pulse Lock budget/.test(warnPulseOver.warningText) && !/Premade/.test(warnPulseOver.warningText),
    warnPulseOver.warningText,
  )
  const warnPremadeAlreadyOn = evaluateCallEstimateWarning({
    breakdown: nonLockedPulseBd,
    lights: rig,
    duration: 133,
    density: 'normal',
    paletteLocked: false,
    pulseLockEnabled: false,
    premade: true,
  })
  check(
    'I6: non-locked theme with premade=true (Pulse Lock off) does not tell the user to try Premade effects',
    warnPremadeAlreadyOn.warn && /try Sparse density$/.test(warnPremadeAlreadyOn.warningText),
    warnPremadeAlreadyOn.warningText,
  )

  // Source-text wiring checks for timelineStore.ts (native, legacy, globalEffects, SUGGESTION 10, IMPORTANT 6)
  const storeSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/stores/timelineStore.ts'), 'utf8')
  const budgetBeforeSpacingCalls = (storeSrc.match(/enforceTransportSpacing\(enforceTransportBudgets\(/g) ?? []).length
  check('S10 / native & legacy store wiring: timelineStore calls enforceTransportBudgets before enforceTransportSpacing on both native and legacy paths',
    budgetBeforeSpacingCalls >= 2, `found ${budgetBeforeSpacingCalls}`)
  check('I5a store wiring: legacy Dynamic globalEffects restrict lightTypeFilter to local LAN types',
    /affectsAllLights:\s*false,\s*\r?\n\s*lightTypeFilter:\s*\[LightType\.LifxBulb,\s*LightType\.GoveeStrip,\s*LightType\.GoveeStripWhite\]/.test(storeSrc))
  check('I6 store wiring: timelineStore passes pulseLockEnabled and premade to evaluateCallEstimateWarning',
    /pulseLockEnabled/.test(storeSrc) && /premade/.test(storeSrc) && /evaluateCallEstimateWarning\(\{[\s\S]{0,400}pulseLockEnabled/.test(storeSrc))
}

console.log(`\ncloudcap checks: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
