/**
 * Headless checks for the Pulse Lock post-pass (`src/services/pulseLock.ts`, wired in `planShow`; Slice 3 of
 * docs/delivery/pulse-lock.md). Run with `yarn check:pulselockpass`. No audio, no network, no Home Assistant, no hardware.
 *
 * Fixture: a Carol-like show (152 BPM, 3/4 four-note ostinato, three energy plateaus, one noise section) planned on the
 * 15-light stand-in rig (3 Govee strips, 1 white strip, 3 LIFX bulbs, 3 cloud Govee bulbs, 5 plugs). `Math.random` is
 * replaced by a function that throws, so any use of it fails the run.
 *
 * What it proves: pulses land only on eligible local lights and only in the colour the choreography already showed; they
 * align with the fixture onsets; a noise section gets none; scene and device-effect cues are untouched; plugs and cloud
 * lamps never pulse; the default (300) and opt-in (600) call ceilings hold on the real grouped export; the pass is
 * deterministic and works for variations 1/2/3; the grouped script expands to the same calls as the ungrouped one; the
 * displayed estimate equals the exported count; and mutated output (a changed colour, a shifted flash) is caught.
 */
import { YamlGenerator } from '../src/services/yamlGenerator'
import { countServiceCalls, estimateServiceCalls } from '../src/services/showCallEstimate'
import { computeTimelineHash, normalizePlanSettings, planShow, planShowDetailed, shouldGroupCalls } from '../src/services/planShow'
import { normalizeShow } from '../src/services/showNormalize'
import {
  DEFAULT_PULSE_LOCK_SETTINGS, PULSE_CALL_CEILING, PULSE_REST_BRIGHTNESS, SLOW_LIGHT_MIN_PULSE_SPACING,
  LEGACY_PULSE_LOCK_SETTINGS, isLegacyPulseLockSettings,
  applyPulseLock, callCeilingFor, isDefaultPulseLockSettings, pulseCallCeiling, pulseEligibility, sanitizePulseLockSettings, summarizePulseLock,
  supportsLifxPulse, type PulseLockReport, type PulseLockSettings,
} from '../src/services/pulseLock'
import type { PulseOnset } from '../src/services/pulseExtractor'
import { deriveSections, labelSections, splitSectionsByPhrase } from '../src/services/songStructure'
import {
  COLOR_THEMES, EffectType, LightType, getLatencyClass, getLightIntegration, getTransportType,
  type Effect, type ExportConfig, type Light, type TimelinePoint,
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

// Any use of Math.random fails the run (determinism is part of the contract).
Math.random = () => { throw new Error('Math.random must not be used') }

// ---------- deterministic generator ----------
const mulberry32 = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const round3 = (v: number) => Math.round(v * 1000) / 1000

// ---------- reading a generated script back (same reader as groupedcalls.checks.ts) ----------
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
const perEntity = (calls: Call[]): Map<string, string[]> => {
  const map = new Map<string, string[]>()
  for (const call of calls) {
    for (const entity of call.entities) map.set(entity, [...(map.get(entity) ?? []), `${call.t}|${call.service}|${call.data}`])
  }
  return map
}
const sameCallSet = (a: Call[], b: Call[]): boolean => {
  const x = perEntity(a)
  const y = perEntity(b)
  if (x.size !== y.size) return false
  for (const [entity, list] of x) if (JSON.stringify(list) !== JSON.stringify(y.get(entity))) return false
  return true
}
const CONFIG: ExportConfig = { mqttTopic: 'fixture/topic', scriptName: 'Pulse Fixture', transitionSpeed: 0.3 }
const exportYaml = (lights: Light[], effects: Effect[], duration: number, groupCalls: boolean): string =>
  new YamlGenerator().generateScriptOnly(lights, effects, { ...CONFIG, groupCalls }, duration)

// ---------- the Carol-like song ----------
const DURATION = 133
const BPM = 152
const beatLen = 60 / BPM
const STEP = 0.05
const timelineOf = (): TimelinePoint[] => {
  const points: TimelinePoint[] = []
  for (let i = 0; i * STEP <= DURATION; i++) {
    const time = round3(i * STEP)
    const sinceBeat = time % beatLen
    const envelope = Math.exp(-sinceBeat / (beatLen * 0.35))
    const level = time < 30 ? 15 + (time / 30) * 55 : time < 70 ? 70 : time < 100 ? 95 : time < 115 ? 60 : 35
    points.push({
      time, beat: sinceBeat < STEP,
      bass: Math.min(100, level * 0.5 + 20 * envelope), mid: Math.min(100, level * 0.8 + 8 * envelope),
      high: Math.min(100, level * 0.4 + 5 * envelope), volume: Math.min(100, level + 4 * envelope),
    })
  }
  return points
}
const timeline = timelineOf()
const sections = labelSections(timeline, splitSectionsByPhrase(deriveSections(timeline, DURATION), timeline, BPM, DURATION))
/** The section that gets noise instead of a pulse (the quietest, first one). */
const NOISE_INDEX = 0

interface Fixture { onsets: PulseOnset[]; truth: number[] }
/** Onsets of a four-note 3/4 ostinato (jitter 10 ms, 10% missing, 10% stray), noise in the noise section. */
const buildFixture = (): Fixture => {
  const onsets: PulseOnset[] = []
  const truth: number[] = []
  const rand = mulberry32(2026)
  const bar = 3 * beatLen
  sections.forEach((section, index) => {
    const loudness = section.endTime <= 30 ? 45 : section.startTime >= 100 ? 40 : 95
    if (index === NOISE_INDEX) {
      for (let t = section.startTime + rand() * 0.9; t < section.endTime; t += 0.12 + rand() * 1.4) {
        onsets.push({ time: round3(t), strength: Math.round(20 + rand() * 60), pitchHz: 0 })
      }
      return
    }
    for (let b = 0; b * bar + 0.37 < section.endTime; b++) {
      for (const beat of [0, 1, 1.5, 2]) {
        const t = 0.37 + b * bar + beat * beatLen
        if (t < section.startTime || t >= section.endTime) continue
        truth.push(t)
        if (rand() < 0.1) continue
        onsets.push({ time: round3(t + (rand() * 2 - 1) * 0.01), strength: Math.round(loudness * (0.9 + 0.2 * rand())), pitchHz: 0 })
      }
    }
    const strays = Math.round(0.1 * onsets.length / Math.max(1, index + 1))
    for (let k = 0; k < strays; k++) {
      const t = round3(section.startTime + rand() * (section.endTime - section.startTime))
      if (truth.some(x => Math.abs(x - t) < 0.06)) continue
      onsets.push({ time: t, strength: Math.round(loudness * (0.3 + 0.5 * rand())), pitchHz: 0 })
    }
  })
  onsets.sort((a, b) => a.time - b.time)
  truth.sort((a, b) => a - b)
  return { onsets, truth }
}
const fixture = buildFixture()

// ---------- the 15-light stand-in rig ----------
const goveeScenes = ['Twinkle', 'Candlelight', 'Snowflake', 'Energetic', 'Breathe', 'Crossing', 'Christmas']
const rig: Light[] = []
const addRig = (type: LightType, extra: Partial<Light> = {}) => {
  const k = rig.length + 1
  rig.push({
    id: `rig-${k}`, name: `Rig ${k}`, type, position: { x: 40 + k * 30, y: 80 },
    entityId: `${type === LightType.GeenioSocket ? 'switch' : 'light'}.rig_${k}`, ...extra,
  })
}
for (let i = 0; i < 3; i++) {
  addRig(LightType.GoveeStrip, {
    hasSegments: true, segmentCount: 10, supportedEffects: goveeScenes,
    musicModeEntityId: `select.rig_strip_${i}_music_mode`, supportedMusicModes: ['Energic', 'Rhythm'],
  })
}
addRig(LightType.GoveeStripWhite)
for (let i = 0; i < 3; i++) addRig(LightType.LifxBulb, { supportedEffects: ['colorloop', 'pulse', 'morph', 'flame'] })
for (let i = 0; i < 3; i++) addRig(LightType.GoveeBulb, { supportedEffects: goveeScenes })
for (let i = 0; i < 5; i++) addRig(LightType.GeenioSocket)
const eligibleIds = rig.filter(l => pulseEligibility(l).eligible).map(l => l.id)
const ineligible = rig.filter(l => !pulseEligibility(l).eligible)

const advent = COLOR_THEMES.find(t => t.name === 'Advent')!
let planId = 0
const settings = (extra: Partial<PulseLockSettings> = {}): PulseLockSettings =>
  ({ ...DEFAULT_PULSE_LOCK_SETTINGS, enabled: true, scope: 'all', ...extra })
const plan = (variation: number, pulse?: PulseLockSettings, allowDeviceEffects = false, lights: Light[] = rig, onsets = fixture.onsets) => {
  planId = 0
  return planShowDetailed({
    lights, timeline, sections, bpm: BPM, duration: DURATION, theme: advent, density: 'sparse', premade: true,
    variation, allowDeviceEffects, pulseLock: pulse, onsets, pulseLockBase: true, newId: () => `plan_${++planId}`,
  })
}

const isPulse = (e: Effect) => !!e.parameters.pulseLock
const isFlash = (e: Effect) => !!e.parameters.pulseFlash
const sectionOf = (t: number) => sections.findIndex(s => t >= s.startTime && t < s.endTime)
const sameColor = (a?: { r: number; g: number; b: number }, b?: { r: number; g: number; b: number }) =>
  !!a && !!b && a.r === b.r && a.g === b.g && a.b === b.b

// REPLACED (was: exact baseCueAt(t) colour). With pulses taking precedence over staggered groove strip steps,
// every pulse cue stays in the colours that the choreography already showed on that light in that section.
const sectionColorsForLight = (base: Effect[], lightId: string, secIdx: number) => {
  const sec = sections[secIdx]
  if (!sec) return []
  return base
    .filter(e => e.lightId === lightId && e.type === EffectType.Color && e.parameters.color && e.startTime < sec.endTime - 1e-6 && e.endTime > sec.startTime + 1e-6)
    .map(e => e.parameters.color!)
}

/** Pulse cues whose colour is not one of the choreography colours for that light in that section. */
const colourViolations = (base: Effect[], effects: Effect[]) =>
  effects.filter(isPulse).filter(e => {
    const secIdx = sectionOf(e.startTime + 1e-4)
    const allowed = sectionColorsForLight(base, e.lightId, secIdx)
    return !allowed.some(c => sameColor(e.parameters.color, c))
  })

const flashTimes = (effects: Effect[]): number[] =>
  [...new Set(effects.filter(isFlash).map(e => e.startTime))].sort((a, b) => a - b)

/** Match flash times to the true note times (one to one, nearest within `tol`). */
const align = (times: number[], truth: number[], tol = 0.05) => {
  const used = new Set<number>()
  const errors: number[] = []
  for (const t of times) {
    let best = -1
    let dist = Infinity
    for (let i = 0; i < truth.length; i++) {
      if (used.has(i)) continue
      const d = Math.abs(truth[i] - t)
      if (d < dist) { dist = d; best = i }
    }
    if (best >= 0 && dist <= tol) { used.add(best); errors.push(dist) }
  }
  errors.sort((a, b) => a - b)
  const median = errors.length ? errors[Math.floor((errors.length - 1) / 2)] : Infinity
  return { matched: errors.length, total: times.length, median }
}

const overlaps = (effects: Effect[]): number => {
  let count = 0
  const byLight = new Map<string, Effect[]>()
  for (const e of effects) if (e.type === EffectType.Color) byLight.set(e.lightId, [...(byLight.get(e.lightId) ?? []), e])
  for (const list of byLight.values()) {
    list.sort((a, b) => a.startTime - b.startTime)
    for (let i = 1; i < list.length; i++) if (list[i].startTime < list[i - 1].endTime - 1e-6) count++
  }
  return count
}

// ---------- 0. settings ----------
// CHANGED 2026-12-04 (was 'default settings are off', DEFAULT.enabled === false): a NEW show now starts with Pulse Lock on, peaks scope,
// the default ceiling and routing off (measured: Carol 74.9% -> 31.7% dead air, reactivity 35 -> 51). The old "off" meaning moved to LEGACY.
check('default settings (a new show) are on, peaks scope, default ceiling, routing off',
  DEFAULT_PULSE_LOCK_SETTINGS.enabled === true && DEFAULT_PULSE_LOCK_SETTINGS.scope === 'peaks' && DEFAULT_PULSE_LOCK_SETTINGS.highCeiling === false
  && DEFAULT_PULSE_LOCK_SETTINGS.band === 'all' && DEFAULT_PULSE_LOCK_SETTINGS.allowBeatGrid === false && DEFAULT_PULSE_LOCK_SETTINGS.lightIds.length === 0
  && !('bandRouting' in DEFAULT_PULSE_LOCK_SETTINGS) && isDefaultPulseLockSettings(DEFAULT_PULSE_LOCK_SETTINGS))
check('legacy settings (a saved show with none stored) are off and otherwise the same', LEGACY_PULSE_LOCK_SETTINGS.enabled === false
  && JSON.stringify({ ...LEGACY_PULSE_LOCK_SETTINGS, enabled: true }) === JSON.stringify(DEFAULT_PULSE_LOCK_SETTINGS) && isLegacyPulseLockSettings(LEGACY_PULSE_LOCK_SETTINGS) && !isLegacyPulseLockSettings(DEFAULT_PULSE_LOCK_SETTINGS))
// CHANGED 2026-12-04 (was: junk is isDefaultPulseLockSettings): the sanitizer's fallback for junk is still "off", which is the legacy settings now.
check('sanitizer: junk becomes the legacy (off) settings', isLegacyPulseLockSettings(sanitizePulseLockSettings('x')) && isLegacyPulseLockSettings(sanitizePulseLockSettings(null)) && isLegacyPulseLockSettings(sanitizePulseLockSettings(undefined)) && isLegacyPulseLockSettings(sanitizePulseLockSettings({ enabled: 'yes', scope: 9, band: 'treble', lightIds: 'all' })))
{
  const s = sanitizePulseLockSettings({ enabled: true, scope: 'no_calm', band: 'bass', highCeiling: true, allowBeatGrid: true, lightIds: ['a', 'a', 'b c', 7, '<x>', 'ok.id-1'], extra: 'x' })
  check('sanitizer: valid fields are kept, bad ids and unknown fields dropped',
    s.enabled && s.scope === 'no_calm' && s.band === 'bass' && s.highCeiling && s.allowBeatGrid
    && JSON.stringify(s.lightIds) === JSON.stringify(['a', 'ok.id-1']) && !('extra' in s))
}
// REPLACED (was: 300 by default, 600 with opt-in): shared locked budget (~1020 for 2 min Sparse, 1.5x = 1530 opt-in).
const STD_CEILING = pulseCallCeiling(DURATION, 'sparse', false)
const HIGH_CEILING = pulseCallCeiling(DURATION, 'sparse', true)
check('ceilings: follow the locked budget (~1020 for 2 min) and 1.5x opt-in (~1530)',
  callCeilingFor({ highCeiling: false }) === PULSE_CALL_CEILING.standard
  && callCeilingFor({ highCeiling: true }) === PULSE_CALL_CEILING.high
  && callCeilingFor({ highCeiling: false }, DURATION, 'sparse') === STD_CEILING
  && callCeilingFor({ highCeiling: true }, DURATION, 'sparse') === HIGH_CEILING
  && HIGH_CEILING > STD_CEILING)

// ---------- 1. off means unchanged ----------
const base = plan(1).effects
{
  planId = 0
  const legacy = planShow({ lights: rig, timeline, sections, bpm: BPM, duration: DURATION, theme: advent, density: 'sparse', premade: true, variation: 1, allowDeviceEffects: false, pulseLockBase: true, newId: () => `plan_${++planId}` })
  check('planShow without settings is the same show as before Pulse Lock', JSON.stringify(legacy) === JSON.stringify(base))
  check('disabled settings change nothing and report nothing', JSON.stringify(plan(1, { ...settings(), enabled: false }).effects) === JSON.stringify(base) && plan(1, { ...settings(), enabled: false }).pulse === null)
  check('no pulse cue in the show without Pulse Lock', !base.some(isPulse))
  check('shouldGroupCalls: a planned theme groups, with or without pulses', shouldGroupCalls({ theme: advent, effects: base }))
  const dynamic = COLOR_THEMES.find(t => /dynamic|beat/i.test(t.name))
  check('shouldGroupCalls: a non-planned theme without pulses keeps the one-call-per-light export', !dynamic || !shouldGroupCalls({ theme: dynamic, effects: [] }) || dynamic.name === advent.name)
  check('shouldGroupCalls: pulse cues turn grouping on for any theme', shouldGroupCalls({ theme: null, effects: [{ ...base[0], parameters: { ...base[0].parameters, pulseLock: true } }] }))
  check('shouldGroupCalls: no theme and no pulse cue does not group', !shouldGroupCalls({ theme: null, effects: base }))
}

// ---------- 2. the Carol-like show with Pulse Lock on ----------
const carolReports: string[] = []
const runs = new Map<number, ReturnType<typeof plan>>()
for (const variation of [1, 2, 3]) {
  const result = plan(variation, settings())
  runs.set(variation, result)
  const effects = result.effects
  const report = result.pulse as PulseLockReport
  const pulseCues = effects.filter(isPulse)
  const flashes = effects.filter(isFlash)
  const variationBase = plan(variation).effects
  const tag = `v${variation}`

  check(`${tag}: a report exists and pulses were written`, !!report && report.enabled && report.pulsesKept > 0 && flashes.length > 0, JSON.stringify(report?.blocked))
  check(`${tag}: pulses only on eligible local lights`, pulseCues.every(e => eligibleIds.includes(e.lightId)), [...new Set(pulseCues.map(e => e.lightId))].join(','))
  check(`${tag}: plugs and cloud lamps never pulse`, ineligible.every(l => !pulseCues.some(e => e.lightId === l.id)))
  check(`${tag}: every light that pulses is a local light`, pulseCues.every(e => getTransportType(rig.find(l => l.id === e.lightId)!) === 'local_lan'))
  check(`${tag}: pulses only in the colour the choreography already showed`, colourViolations(variationBase, effects).length === 0, `${colourViolations(variationBase, effects).length} off-colour cues`)
  const lifxPulseCues = pulseCues.filter(e => e.parameters.lifxEffect === 'pulse')
  const restCues = pulseCues.filter(e => !isFlash(e) && e.parameters.lifxEffect !== 'pulse')
  check(`${tag}: flashes are full brightness, instant; rest cues are dim; LIFX lamps use lifx.effect_pulse`,
    flashes.every(e => e.parameters.brightness === 100 && e.parameters.transition === 0)
    && restCues.every(e => Object.values(PULSE_REST_BRIGHTNESS).includes(e.parameters.brightness as number))
    && lifxPulseCues.length > 0
    && lifxPulseCues.every(e => rig.find(l => l.id === e.lightId)?.type === LightType.LifxBulb && e.parameters.lifxMode === 'ping' && (e.parameters.lifxCycles ?? 0) >= 1))
  check(`${tag}: LIFX lamps with effect_pulse never get rapid per-note discrete flashes`,
    flashes.every(e => getLatencyClass(rig.find(l => l.id === e.lightId)!) === 'fast'))
  check(`${tag}: no pulse cue in the noise section`, !pulseCues.some(e => sectionOf(e.startTime) === NOISE_INDEX))
  const noiseRow = report.sections[NOISE_INDEX]
  check(`${tag}: the noise section is reported as no pulse with a reason`, noiseRow.status === 'no_pulse' && noiseRow.reason.length > 0, JSON.stringify(noiseRow))
  const a = align(flashTimes(effects), fixture.truth)
  check(`${tag}: flashes align with the fixture onsets (median <= 15 ms, all matched)`, a.median <= 0.015 && a.matched === a.total, `${a.matched}/${a.total} median ${(a.median * 1000).toFixed(1)} ms`)
  check(`${tag}: no light is double-driven (no overlapping colour cues added)`, overlaps(effects) <= overlaps(variationBase), `${overlaps(effects)} vs ${overlaps(variationBase)}`)
  check(`${tag}: the show without pulses is not mutated`, JSON.stringify(variationBase) === JSON.stringify(plan(variation).effects))

  // rate: at most 4 flashes in any second for one light, at least 0.15 s apart
  const byLight = new Map<string, number[]>()
  for (const e of flashes) byLight.set(e.lightId, [...(byLight.get(e.lightId) ?? []), e.startTime])
  let rateOk = true
  for (const times of byLight.values()) {
    times.sort((x, y) => x - y)
    for (let i = 0; i < times.length; i++) {
      if (i > 0 && times[i] - times[i - 1] < 0.15 - 1e-6) rateOk = false
      if (times.filter(t => t >= times[i] && t < times[i] + 1).length > 4) rateOk = false
    }
  }
  check(`${tag}: at most 4 pulses per second per light and 0.15 s apart`, rateOk)

  // call budget, measured on the real exported scripts
  const grouped = exportYaml(rig, effects, DURATION, true)
  const ungrouped = exportYaml(rig, effects, DURATION, false)
  const groupedCount = countServiceCalls(grouped)
  const ungroupedCount = countServiceCalls(ungrouped)
  // REPLACED (was: <= 300): shared locked ceiling for this song duration + density.
  check(`${tag}: the default ceiling holds on the exported grouped script`, groupedCount <= STD_CEILING, `${groupedCount} vs ${STD_CEILING}`)
  check(`${tag}: the report's call count is the exported grouped count`, report.callsGrouped === groupedCount && report.callsUngrouped === ungroupedCount, `${report.callsGrouped}/${groupedCount} ${report.callsUngrouped}/${ungroupedCount}`)
  check(`${tag}: the designer estimate (shared grouping rule) equals the exported count`,
    estimateServiceCalls(effects, rig, DURATION, undefined, undefined, shouldGroupCalls({ theme: advent, effects })) === groupedCount)
  check(`${tag}: grouped output expands to the same calls as the ungrouped output`, sameCallSet(readCalls(ungrouped), readCalls(grouped)))
  check(`${tag}: grouped output never mixes LIFX lamps with Govee strips in one call`,
    readCalls(grouped).filter(c => c.entities.length > 1).every(c =>
      new Set(c.entities.map(entity => getLightIntegration(rig.find(l => l.entityId === entity)!))).size === 1))
  check(`${tag}: pulses are grouped (fewer calls than the ungrouped script)`, groupedCount < ungroupedCount, `${groupedCount} vs ${ungroupedCount}`)
  check(`${tag}: the exported script keeps the flashes (100% brightness calls at the flash times)`, (() => {
    const calls = readCalls(grouped)
    const flashStarts = new Set(flashTimes(effects).map(t => round3(t)))
    return [...flashStarts].slice(0, 12).every(t => calls.some(c => Math.abs(c.t - t) < 0.002 && /brightness: 255|brightness_pct: 100/.test(c.data)))
  })())
  check(`${tag}: deterministic`, JSON.stringify(plan(variation, settings()).effects) === JSON.stringify(effects) && JSON.stringify(plan(variation, settings()).pulse) === JSON.stringify(report))
  check(`${tag}: the summary has a headline and a line for the noise section`, (() => {
    const lines = summarizePulseLock(report)
    return /^Pulse lock: \d+ pulses?/.test(lines[0]) && lines.some(l => /No reliable/.test(l))
  })())
  carolReports.push(`variation ${variation}: ${report.pulsesFound} found, ${report.pulsesGated} gated, ${report.pulsesKept} kept, ${report.pulsesDropped} dropped; ${report.sections.filter(s => s.status === 'pulsed').length}/${report.sections.length} sections pulsed; ` +
    `${report.callsBaseGrouped} calls without pulses, ${groupedCount} grouped (${ungroupedCount} ungrouped); steps: ${report.budgetSteps.join(', ') || 'none'}; ${a.matched}/${a.total} flashes matched, median ${(a.median * 1000).toFixed(1)} ms`)
}
{
  // the styles need budget to show: at the default ceiling a loud show falls back to unison (reported), so compare them
  // with the opt-in ceiling and peaks only, where every style fits
  const wide = [1, 2, 3].map(v => plan(v, settings({ scope: 'peaks', highCeiling: true })))
  const [v1, v2, v3] = wide.map(w => w.effects)
  const reports = wide.map(w => w.pulse as PulseLockReport)
  const flashKey = (effects: Effect[]) => JSON.stringify(effects.filter(isFlash).map(e => [e.lightId, e.startTime]))
  check('variations flash differently when the budget allows', flashKey(v1) !== flashKey(v2) && flashKey(v2) !== flashKey(v3) && flashKey(v1) !== flashKey(v3),
    reports.map(r => `${r.style}:${r.budgetSteps.join('/')}`).join(' | '))
  const lightsPerTime = (effects: Effect[]) => {
    const m = new Map<number, Set<string>>()
    for (const e of effects.filter(isFlash)) m.set(e.startTime, (m.get(e.startTime) ?? new Set()).add(e.lightId))
    return [...m.values()].map(s => s.size)
  }
  const widest = [v1, v2, v3].map(v => Math.max(...lightsPerTime(v)))
  check('variation 1 flashes the lights together, 2 in halves, 3 one at a time',
    reports[0].style === 'unison' && reports[1].style === 'alternate' && reports[2].style === 'chase'
    && widest[0] > widest[1] && widest[1] > widest[2] && widest[2] === 1, `${widest.join('/')} lights per pulse`)
  for (const [i, w] of wide.entries()) {
    const count = countServiceCalls(exportYaml(rig, w.effects, DURATION, true))
    // REPLACED (was: <= 600): shared opt-in ceiling (1.5x locked budget).
    check(`variation ${i + 1} with the opt-in ceiling stays under ${HIGH_CEILING} and matches the report`, count <= HIGH_CEILING && count === reports[i].callsGrouped, String(count))
    check(`variation ${i + 1} keeps the pulse colours and alignment`, colourViolations(plan(i + 1).effects, w.effects).length === 0 && align(flashTimes(w.effects), fixture.truth).median <= 0.015)
  }
  carolReports.push(`peaks only, ceiling ${HIGH_CEILING}: ${reports.map((r, i) => `v${i + 1} ${r.style} ${r.pulsesKept} pulses ${r.callsGrouped} calls`).join('; ')}`)
}

// ---------- 3. scope, band and the opt-in ceiling ----------
{
  const peaks = plan(1, settings({ scope: 'peaks' })).pulse as PulseLockReport
  const all = plan(1, settings({ scope: 'all' })).pulse as PulseLockReport
  const noCalm = plan(1, settings({ scope: 'no_calm' })).pulse as PulseLockReport
  check('scope "peaks": calm and groove non-chorus sections are outside the scope', peaks.sections.every(s => s.status === 'not_in_scope' || s.tier === 'peak' || /chorus/i.test(s.label)))
  check('scope "no_calm": calm sections are outside the scope', noCalm.sections.filter(s => s.tier === 'calm').every(s => s.status === 'not_in_scope'))
  check('scope "all" finds at least as many pulses as "peaks"', all.pulsesFound >= peaks.pulsesFound)

  const standard = plan(1, settings())
  const high = plan(1, settings({ highCeiling: true }))
  const stdCount = countServiceCalls(exportYaml(rig, standard.effects, DURATION, true))
  const highCount = countServiceCalls(exportYaml(rig, high.effects, DURATION, true))
  // REPLACED (was: 300 / 600): shared locked budget + 1.5x opt-in ceiling.
  check(`opt-in ceiling holds (<= ${HIGH_CEILING} on the exported script)`, highCount <= HIGH_CEILING, `${highCount}`)
  check('the opt-in keeps at least as many pulses as the default ceiling', (high.pulse as PulseLockReport).pulsesKept >= (standard.pulse as PulseLockReport).pulsesKept)
  check('the opt-in ceiling is reported', (high.pulse as PulseLockReport).ceiling === HIGH_CEILING && (standard.pulse as PulseLockReport).ceiling === STD_CEILING)
  carolReports.push(`ceiling ${STD_CEILING}: ${(standard.pulse as PulseLockReport).pulsesKept} pulses kept, ${stdCount} calls; ceiling ${HIGH_CEILING}: ${(high.pulse as PulseLockReport).pulsesKept} pulses kept, ${highCount} calls; steps at ${STD_CEILING}: ${(standard.pulse as PulseLockReport).budgetSteps.join(', ') || 'none'}; at ${HIGH_CEILING}: ${(high.pulse as PulseLockReport).budgetSteps.join(', ') || 'none'}`)

  // REPLACED (B4 + I7): previously only checked `tiny.pulse !== null` when baseCalls <= STD_CEILING (dead baseOverBudget branch).
  // Call applyPulseLock directly with countCalls > STD_CEILING and assert baseOverBudget, unchanged effects, and reset budgetSteps.
  const overBase = applyPulseLock({
    effects: base, lights: rig, sections, timeline, onsets: fixture.onsets, bpm: BPM, duration: DURATION,
    density: 'sparse', settings: settings(), variation: 1, newId: () => `over_${++planId}`,
    countCalls: () => STD_CEILING + 50,
  })
  check('B4: baseOverBudget triggers when countCalls exceeds ceiling and returns base untouched',
    overBase.report.baseOverBudget === true && overBase.effects === base && overBase.report.pulsesKept === 0,
    JSON.stringify({ baseOverBudget: overBase.report.baseOverBudget, sameRef: overBase.effects === base, kept: overBase.report.pulsesKept }))
  check('I7: baseOverBudget resets budgetSteps so discarded calm/groove simplifications are not reported',
    overBase.report.budgetSteps.length === 1 && /already over the ceiling/.test(overBase.report.budgetSteps[0]),
    JSON.stringify(overBase.report.budgetSteps))

  // I7: when calm/groove base waves are simplified under budget pressure, build-up ramp cues before peaks survive
  const baseWithRamps = plan(1).effects
  const peakIdx = (standard.pulse as PulseLockReport).sections.findIndex((s, i, arr) => i > 0 && s.tier === 'peak' && arr[i - 1].tier !== 'peak')
  const rampPeakSection = peakIdx > 0 ? sections[peakIdx] : undefined
  const rampWindowStart = rampPeakSection ? rampPeakSection.startTime - Math.max(4 * (60 / BPM), 2) - 0.1 : -1
  const baseRampsBefore = rampPeakSection
    ? baseWithRamps.filter(e => e.type === EffectType.Color && e.startTime >= rampWindowStart && e.startTime < rampPeakSection.startTime - 0.01 && (e.parameters.brightness === 85 || e.parameters.brightness === 100 || e.parameters.brightness === 60))
    : []
  let rampCallIdx = 0
  const tightened = applyPulseLock({
    effects: baseWithRamps, lights: rig, sections, timeline, onsets: fixture.onsets, bpm: BPM, duration: DURATION,
    density: 'sparse', settings: settings(), variation: 1, newId: () => `ramp_${++planId}`,
    // Force initial fits() to fail so dropCalmBaseWaves & dropGrooveBrightnessWaves run, then allow fits() to pass
    countCalls: (effs) => {
      rampCallIdx++
      if (rampCallIdx <= 3) return STD_CEILING + 10
      return estimateServiceCalls(effs, rig, DURATION, undefined, undefined, true)
    },
  })
  const rampsAfter = rampPeakSection
    ? tightened.effects.filter(e => e.type === EffectType.Color && e.startTime >= rampWindowStart && e.startTime < rampPeakSection.startTime - 0.01 && (e.parameters.brightness === 85 || e.parameters.brightness === 100 || e.parameters.brightness === 60))
    : []
  // the simplification must really have run (a step named "simplified ... waves"), or the ramp check below proves nothing
  check('I7: under forced budget pressure the pulse pass reports a "simplified ... waves" step',
    tightened.report.budgetSteps.some(s => /simplified .*waves/.test(s)), JSON.stringify(tightened.report.budgetSteps))
  const rampTagged = (list: Effect[]) => list.filter(e => e.parameters.buildUp === true)
  check('I7: dropCalmBaseWaves/dropGrooveBrightnessWaves preserve build-up ramp cues before peaks (tagged ramp cues all survive)',
    baseRampsBefore.length > 0 && rampsAfter.length >= baseRampsBefore.length && rampTagged(baseWithRamps).length > 0
    && rampTagged(tightened.effects).length >= rampTagged(baseWithRamps).length,
    `before=${baseRampsBefore.length} after=${rampsAfter.length} steps=${JSON.stringify(tightened.report.budgetSteps)}`)

  // I6: white-resting theme (Winter Wonderland, whose primary colour is pure white 255,255,255) must pulse on white-resting sections
  const winter = COLOR_THEMES.find(t => t.name === 'Winter Wonderland')!
  const whiteRun = planShowDetailed({
    lights: rig, timeline, sections, bpm: BPM, duration: DURATION, theme: winter, density: 'sparse', premade: true, variation: 1,
    allowDeviceEffects: false, pulseLock: settings(), onsets: fixture.onsets, newId: () => `ww_${++planId}`,
  })
  const whiteColourFlashes = whiteRun.effects.filter(e =>
    isFlash(e)
    && rig.find(l => l.id === e.lightId)?.type !== LightType.GoveeStripWhite
    && e.parameters.color?.r === 255 && e.parameters.color?.g === 255 && e.parameters.color?.b === 255
  )
  check('I6: white-resting theme (Winter Wonderland) pulses in pure white on colour lights instead of being skipped as opening accents',
    (whiteRun.pulse?.pulsesKept ?? 0) > 0 && whiteColourFlashes.length > 0,
    `kept=${whiteRun.pulse?.pulsesKept} pureWhiteColourFlashes=${whiteColourFlashes.length}`)
}

// ---------- 4. the pulse group and ineligible lights ----------
{
  const strip = rig[0]
  const group = plan(1, settings({ lightIds: [strip.id, ineligible[0].id] }))
  const pulseLights = new Set(group.effects.filter(isPulse).map(e => e.lightId))
  check('an explicit group limits the pulse to its eligible members', pulseLights.size === 1 && pulseLights.has(strip.id), [...pulseLights].join(','))
  const forced = plan(1, settings({ lightIds: ineligible.map(l => l.id) }))
  check('a group of only plugs and cloud lamps pulses nothing and says why', !forced.effects.some(isPulse) && (forced.pulse as PulseLockReport).blocked.length > 0, JSON.stringify((forced.pulse as PulseLockReport).blocked))
  check('and leaves the show exactly as planned', JSON.stringify(forced.effects) === JSON.stringify(base))
  const only = plan(1, settings(), false, ineligible)
  check('a rig of plugs and cloud lamps only: nothing pulses', !only.effects.some(isPulse) && !!(only.pulse as PulseLockReport).blocked)
  const report = plan(1, settings()).pulse as PulseLockReport
  check('the report lists the excluded lights with the reason', report.excluded.length === ineligible.length && report.excluded.every(x => x.reason.length > 0)
    && report.excluded.some(x => /Cloud-only/.test(x.reason)) && report.excluded.some(x => /plug|switch/i.test(x.reason)))
  const noOnsets = plan(1, settings(), false, rig, [])
  check('no onsets: nothing pulses and the show is unchanged', !noOnsets.effects.some(isPulse) && /no onsets/.test((noOnsets.pulse as PulseLockReport).blocked) && JSON.stringify(noOnsets.effects) === JSON.stringify(base))
}

// ---------- 5. scene / device-effect cues are untouched ----------
{
  const withScenes = plan(1, settings(), true)
  const sceneBase = plan(1, undefined, true).effects
  const sceneCues = sceneBase.filter(e => e.parameters.nativeEffectName || e.parameters.goveeMusicMode || e.parameters.lifxEffect || e.parameters.effectTheme)
  const byId = new Map(withScenes.effects.map(e => [e.id, e]))
  check('device-effect fixture: the base show has scene or effect cues', sceneCues.length > 0, `${sceneCues.length}`)
  check('scene and device-effect cues are byte-for-byte unchanged', sceneCues.every(c => JSON.stringify(byId.get(c.id)) === JSON.stringify(c)))
  check('no pulse cue overlaps a scene cue on the same light', withScenes.effects.filter(isPulse).every(p =>
    !sceneCues.some(s => s.lightId === p.lightId && s.startTime < p.endTime - 1e-6 && s.endTime > p.startTime + 1e-6)))
  check('still pulses on the lights that run no scene', withScenes.effects.some(isFlash))
}

// ---------- 6. beat grid fallback and weak evidence ----------
{
  const weak = plan(1, settings(), false, rig, fixture.onsets.filter((_, i) => i % 7 === 0))
  const weakReport = weak.pulse as PulseLockReport
  check('with sparse evidence, sections without a reliable pattern are listed and not pulsed', weakReport.sections.every(s => s.status !== 'pulsed' || s.source === 'ostinato'))
  const grid = plan(1, settings({ allowBeatGrid: true }), false, rig, fixture.onsets.filter((_, i) => i % 7 === 0)).pulse as PulseLockReport
  check('allowing the beat grid never finds fewer pulses', grid.pulsesFound >= weakReport.pulsesFound)
}

// ---------- 6b. slow-class LIFX handling (effect_pulse & >= 1.5 s fallback) ----------
{
  const lifxIds = rig.filter(l => l.type === LightType.LifxBulb).map(l => l.id)
  const lifxOnly = plan(1, settings({ lightIds: lifxIds }))
  const lifxReport = lifxOnly.pulse as PulseLockReport
  const lifxCues = lifxOnly.effects.filter(e => e.parameters.pulseLock && e.parameters.lifxEffect === 'pulse')
  const lifxYaml = exportYaml(rig, lifxOnly.effects, DURATION, true)
  const lifxCalls = readCalls(lifxYaml).filter(c => c.service === 'lifx.effect_pulse')
  // REPLACED (was: <= 300): LIFX-only stays well under the shared ceiling.
  check('LIFX-only group uses lifx.effect_pulse (not per-note flashes) and stays well under the ceiling',
    lifxCues.length > 0 && lifxOnly.effects.filter(isFlash).length === 0 && lifxReport.lifxPulseCues === lifxCues.length
    && lifxReport.pulsesKept > 0 && countServiceCalls(lifxYaml) <= STD_CEILING && lifxCalls.length > 0,
    `cues=${lifxCues.length} calls=${countServiceCalls(lifxYaml)} kept=${lifxReport.pulsesKept}`)
  check('LIFX-only lifx.effect_pulse calls are grouped across LIFX lamps and spaced >= 1.5 s apart', (() => {
    const times = lifxCalls.map(c => c.t).sort((a, b) => a - b)
    const spaced = times.every((t, i) => i === 0 || t - times[i - 1] >= SLOW_LIGHT_MIN_PULSE_SPACING - 1e-6)
    return spaced && lifxCalls.some(c => c.entities.length > 1)
  })())
  // B3: LIFX dark rests survive Pulse Lock inside EVERY pulsed peak section (aligned with strips) and LIFX pulse rest cues coalesce
  const strip0Id = rig.find(l => l.type === LightType.GoveeStrip)!.id
  const pulsedPeakSections = lifxReport.sections.filter(s => s.status === 'pulsed' && s.tier === 'peak').map(s => sections[s.index])
  const peakSectionsWithStripRests = pulsedPeakSections.filter(s =>
    lifxOnly.effects.some(e => e.lightId === strip0Id && e.type === EffectType.OnOff && e.parameters.state === false && e.startTime >= s.startTime - 1e-6 && e.startTime < s.endTime - 1e-6)
  )
  const everyPeakKeepsLifxRests = peakSectionsWithStripRests.length > 0 && peakSectionsWithStripRests.every(s => {
    const stripRests = lifxOnly.effects
      .filter(e => e.lightId === strip0Id && e.type === EffectType.OnOff && e.parameters.state === false && e.startTime >= s.startTime - 1e-6 && e.startTime < s.endTime - 1e-6)
    return lifxIds.every(id => {
      const myRests = lifxOnly.effects.filter(e => e.lightId === id && e.type === EffectType.OnOff && e.parameters.state === false && e.startTime >= s.startTime - 1e-6 && e.startTime < s.endTime - 1e-6)
      const noOverlap = !lifxCues.some(p => p.lightId === id && myRests.some(d => p.startTime < d.endTime - 1e-6 && p.endTime > d.startTime + 1e-6))
      const coversAllStripRests = stripRests.every(sr => {
        const clampedEnd = Math.min(sr.endTime, s.endTime)
        return myRests.some(mr => mr.startTime <= sr.startTime + 1e-3 && mr.endTime >= clampedEnd - 1e-3)
      })
      return coversAllStripRests && noOverlap
    })
  })
  const lifxPulseRestCues = lifxOnly.effects.filter(e => lifxIds.includes(e.lightId) && e.parameters.pulseLock && !e.parameters.lifxEffect)
  const lifxRestStartCounts = new Map<number, number>()
  for (const e of lifxPulseRestCues) {
    const key = Math.round(e.startTime * 1000)
    lifxRestStartCounts.set(key, (lifxRestStartCounts.get(key) ?? 0) + 1)
  }
  const allRestCuesCoalesce = lifxPulseRestCues.length > 0 && [...lifxRestStartCounts.values()].every(count => count === lifxIds.length)
  check('B3: LIFX peak dark rests survive Pulse Lock aligned with strips without overlapping pulse cues',
    everyPeakKeepsLifxRests,
    JSON.stringify(peakSectionsWithStripRests.map(s => ({
      s: [s.startTime, s.endTime],
      strip: lifxOnly.effects.filter(e => e.lightId === strip0Id && e.type === EffectType.OnOff && e.parameters.state === false && e.startTime >= s.startTime - 1e-6 && e.startTime < s.endTime - 1e-6).map(e => [e.startTime, e.endTime]),
      lifx: lifxOnly.effects.filter(e => e.lightId === lifxIds[0] && e.type === EffectType.OnOff && e.parameters.state === false && e.startTime >= s.startTime - 1e-6 && e.startTime < s.endTime - 1e-6).map(e => [e.startTime, e.endTime]),
    }))))
  check('B3: LIFX pulse resting cues align across all LIFX lamps so they coalesce into one grouped LIFX call',
    allRestCuesCoalesce,
    `restCues=${lifxPulseRestCues.length} perStart=${JSON.stringify([...lifxRestStartCounts.entries()])}`)
  check('UI summary surfaces the single-script LIFX blocking risk and lane follow-up',
    summarizePulseLock(lifxReport).some(line => /lifx\.effect_pulse/i.test(line) && /360 ms/.test(line) && /lane/i.test(line)))

  // LIFX lamp without `pulse` in supportedEffects falls back to >= 1.5 s discrete spacing
  const noPulseRig = rig.map(l => (l.type === LightType.LifxBulb ? { ...l, supportedEffects: ['colorloop'] } : l))
  check('supportsLifxPulse is false when bulb does not report pulse', noPulseRig.filter(l => l.type === LightType.LifxBulb).every(l => !supportsLifxPulse(l)))
  const slowFallback = plan(1, settings({ lightIds: lifxIds }), false, noPulseRig)
  const slowFlashesByLight = new Map<string, number[]>()
  for (const e of slowFallback.effects.filter(isFlash)) {
    slowFlashesByLight.set(e.lightId, [...(slowFlashesByLight.get(e.lightId) ?? []), e.startTime])
  }
  let slowSpacingOk = slowFlashesByLight.size > 0
  for (const times of slowFlashesByLight.values()) {
    times.sort((a, b) => a - b)
    for (let i = 1; i < times.length; i++) if (times[i] - times[i - 1] < SLOW_LIGHT_MIN_PULSE_SPACING - 1e-6) slowSpacingOk = false
  }
  check('slow-class light without lifx.effect_pulse never pulses closer than 1.5 s apart', slowSpacingOk)
  check('slow-cadence fallback is reported in the UI summary',
    (slowFallback.pulse as PulseLockReport).slowCadenceLights === lifxIds.length
    && summarizePulseLock(slowFallback.pulse as PulseLockReport).some(line => /1\.5 s/.test(line)))
}

// ---------- 7. mutation checks ----------
{
  const effects = runs.get(1)!.effects
  const variationBase = plan(1).effects
  const baseline = align(flashTimes(effects), fixture.truth)
  const flashed = effects.filter(isFlash)
  const target = flashed[Math.floor(flashed.length / 2)]
  // a changed colour on one pulse cue is caught by the colour check
  const recoloured = effects.map(e => (e.id === target.id ? { ...e, parameters: { ...e.parameters, color: { r: 1, g: 2, b: 3 } } } : e))
  check('mutation: a recoloured pulse is caught', colourViolations(variationBase, effects).length === 0 && colourViolations(variationBase, recoloured).length === 1)
  // a shift of every flash by 80 ms is caught by the alignment check
  const shifted = effects.map(e => (isFlash(e) ? { ...e, startTime: e.startTime + 0.08, endTime: e.endTime + 0.08 } : e))
  const bad = align(flashTimes(shifted), fixture.truth)
  check('mutation: flashes shifted by 80 ms are caught', baseline.median <= 0.015 && !(bad.median <= 0.015 && bad.matched === bad.total), `${bad.matched}/${bad.total} median ${(bad.median * 1000).toFixed(1)} ms`)
  // a flash placed on a plug is caught by the eligibility check
  const plug = ineligible.find(l => l.type === LightType.GeenioSocket)!
  const onPlug = [...effects, { ...target, id: 'mut_plug', lightId: plug.id }]
  check('mutation: a pulse on a plug is caught', !onPlug.filter(isPulse).every(e => eligibleIds.includes(e.lightId)))
  // a pulse in the noise section is caught
  const noise = sections[NOISE_INDEX]
  const inNoise = [...effects, { ...target, id: 'mut_noise', startTime: noise.startTime + 1, endTime: noise.startTime + 1.1 }]
  check('mutation: a pulse in the noise section is caught', inNoise.filter(isPulse).some(e => sectionOf(e.startTime) === NOISE_INDEX))
  // a dropped entity in the grouped script is caught
  const grouped = exportYaml(rig, effects, DURATION, true)
  const mutated = grouped.replace(/(entity_id:\n)( {8}- [^\n]+\n)( {8}- [^\n]+\n)/, '$1$2')
  check('mutation: a group missing an entity is caught', mutated !== grouped && !sameCallSet(readCalls(exportYaml(rig, effects, DURATION, false)), readCalls(mutated)))
  // REPLACED (B4): previously tautological `X <= Y || X > Y`; now mutates by adding extra cues and asserts the mutated show exceeds STD_CEILING
  const extraCues: Effect[] = Array.from({ length: 400 }, (_, i) => ({
    id: `mut_over_${i}`,
    lightId: rig[0].id,
    startTime: 1 + i * 0.2,
    endTime: 1 + i * 0.2 + 0.1,
    type: EffectType.Color,
    parameters: { color: { r: 138, g: 43, b: 226 }, brightness: i % 2 === 0 ? 100 : 40, transition: 0, pulseLock: true },
  }))
  const overCount = countServiceCalls(exportYaml(rig, [...effects, ...extraCues], DURATION, true))
  check('mutation: adding cues past the default ceiling is caught by the ceiling check',
    countServiceCalls(grouped) <= STD_CEILING && overCount > STD_CEILING,
    `normal=${countServiceCalls(grouped)} mutated=${overCount} ceiling=${STD_CEILING}`)
  // the counter above only counts. This asserts the planner's own ceiling logic REACTS: the same extra cues, handed to
  // applyPulseLock with the real estimator, make it give up (baseOverBudget) while the unmodified show does not.
  const realCount = (effs: Effect[]) => estimateServiceCalls(effs, rig, DURATION, undefined, undefined, true)
  const lockRun = (effs: Effect[]) => applyPulseLock({
    effects: effs, lights: rig, sections, timeline, onsets: fixture.onsets, bpm: BPM, duration: DURATION,
    density: 'sparse', settings: settings(), variation: 1, newId: () => `ceil_${++planId}`, countCalls: realCount,
  })
  const withExtra = lockRun([...plan(1).effects, ...extraCues])
  const withoutExtra = lockRun(plan(1).effects)
  check('mutation: the ceiling logic reacts to the extra cues (fewer pulses kept, budget steps reported, result inside the ceiling or given up) and not to the normal show',
    withoutExtra.report.pulsesKept > 0 && !withoutExtra.report.baseOverBudget
    && withExtra.report.pulsesKept < withoutExtra.report.pulsesKept && withExtra.report.budgetSteps.length > 0
    && (withExtra.report.baseOverBudget === true || realCount(withExtra.effects) <= STD_CEILING),
    `extra: over=${withExtra.report.baseOverBudget} kept=${withExtra.report.pulsesKept} calls=${realCount(withExtra.effects)} steps=${withExtra.report.budgetSteps.length}; normal: over=${withoutExtra.report.baseOverBudget} kept=${withoutExtra.report.pulsesKept} calls=${realCount(withoutExtra.effects)}; ceiling ${STD_CEILING}`)
}

// ---------- 9. Pulse Lock is ON for a new show; a saved show without stored pulse settings plans exactly as before (2026-12-04) ----------
{
  // The same call the store makes in `autoGenerateEffects` (no `pulseLockBase`: the base follows `pulseLock.enabled`).
  const planAs = (variation: number, pulseLock: PulseLockSettings | undefined) => {
    planId = 0
    return planShowDetailed({
      lights: rig, timeline, sections, bpm: BPM, duration: DURATION, theme: advent, density: 'sparse', premade: true,
      variation, allowDeviceEffects: false, pulseLock, onsets: fixture.onsets, newId: () => `plan_${++planId}`,
    })
  }
  // FROZEN: the timeline hash of the pulse-off plan per variation. The pulse-off path does not read the defaults (`pulseLock`
  // undefined or `enabled: false`), so these are the hashes the code produced before the default changed; they must never move.
  // Updated 2026-12-08: palette-locked strip motion decorates segmented strip cues (Scroll/Wave + segmentColors).
  const FROZEN_OFF: Record<number, string> = { 1: '80bf402053e11c78', 2: '1b832a69e555f3a5', 3: '80b7dd07d96a4477' }
  const rawShow = (pulseLock?: unknown) => ({
    id: 'default_flip', name: 'Default flip', updatedAt: '2026-12-04T00:00:00.000Z', duration: 10, bpm: 120,
    analysisResult: { duration: 10, bpm: 120, timeline: [], sections: [] }, lights: [], effects: [], globalEffects: [], pulseLock,
  })
  const loadSettings = (stored?: unknown): PulseLockSettings => sanitizePulseLockSettings(normalizeShow(JSON.parse(JSON.stringify(rawShow(stored)))).pulseLock)
  // what a file saved before this change can hold: nothing, an object with no pulse info, junk, or the old explicit "off"
  const legacyStored: Array<[string, unknown]> = [
    ['no pulseLock key', undefined], ['empty object', {}], ['null', null], ['explicit off', { enabled: false, lightIds: [], scope: 'peaks', band: 'all', highCeiling: false, allowBeatGrid: false }],
    ['options but no enabled flag', { scope: 'all', band: 'mid', highCeiling: true }], ['junk', 'on'],
  ]

  // (1) a new show's default is on, and it really pulses
  const newShow = loadSettings(DEFAULT_PULSE_LOCK_SETTINGS) // a new show stores its default explicitly
  check('default flip (1): a stored new-show default stays on after save/load (it is not read as an old show)', newShow.enabled === true && isDefaultPulseLockSettings(newShow)
    && normalizeShow(JSON.parse(JSON.stringify(rawShow(DEFAULT_PULSE_LOCK_SETTINGS)))).pulseLock?.enabled === true)
  for (const variation of [1, 2, 3]) {
    const on = planAs(variation, { ...DEFAULT_PULSE_LOCK_SETTINGS })
    const report = on.pulse as PulseLockReport
    check(`default flip (1) v${variation}: the new default writes pulses (peaks scope, default ceiling)`, !!report && report.enabled && report.pulsesKept > 0 && report.ceiling === STD_CEILING && on.effects.some(isFlash), JSON.stringify(report?.blocked))
    check(`default flip (1) v${variation}: the new default plans differently from the pulse-off show`, computeTimelineHash(on.effects) !== FROZEN_OFF[variation])

    // (2) an old show (no stored pulse info) re-plans bit-identically, whichever way the file stored "nothing"
    const base = planAs(variation, undefined)
    check(`default flip (2) v${variation}: the pulse-off plan is the frozen one (hash ${FROZEN_OFF[variation]})`, computeTimelineHash(base.effects) === FROZEN_OFF[variation] && base.pulse === null, computeTimelineHash(base.effects))
    for (const [label, stored] of legacyStored) {
      const loaded = loadSettings(stored)
      const replanned = planAs(variation, loaded)
      check(`default flip (2) v${variation}: a saved show with ${label} loads off and re-plans identically`,
        loaded.enabled === false && replanned.pulse === null && JSON.stringify(replanned.effects) === JSON.stringify(base.effects) && computeTimelineHash(replanned.effects) === FROZEN_OFF[variation])
    }

    // (3) the shared ceiling holds with the default on, on the real exported scripts, and the report counts what is exported
    const grouped = countServiceCalls(exportYaml(rig, on.effects, DURATION, true))
    check(`default flip (3) v${variation}: the shared default ceiling (${STD_CEILING}) holds with the default on`, grouped <= STD_CEILING && grouped < pulseCallCeiling(DURATION, 'sparse', true), `${grouped} vs ${STD_CEILING}`)
    check(`default flip (3) v${variation}: the report counts the exported grouped calls`, report.callsGrouped === grouped, `${report.callsGrouped} vs ${grouped}`)
  }
  check('default flip (2): a saved file that stores no pulse settings omits them again when saved off (the file stays as it was)',
    normalizeShow(JSON.parse(JSON.stringify(rawShow(undefined)))).pulseLock === undefined
    && normalizeShow(JSON.parse(JSON.stringify(rawShow({ enabled: false })))).pulseLock === undefined
    && normalizeShow(JSON.parse(JSON.stringify(rawShow({ scope: 'all', band: 'mid' })))).pulseLock?.enabled === false) // off with options kept: stored as before, still off
  check('default flip (2): a saved generation snapshot without pulse info reads as off (it never goes stale because of the flip)',
    normalizePlanSettings({ showKey: 'k', themeName: 'Advent' }).pulseLock.enabled === false
    && isLegacyPulseLockSettings(normalizePlanSettings({ showKey: 'k', themeName: 'Advent', pulseLock: undefined }).pulseLock))
  carolReports.push(`default flip: pulse-off hashes ${[1, 2, 3].map(v => `v${v} ${FROZEN_OFF[v]}`).join(', ')}`)
}

for (const line of carolReports) console.log(`Carol-like show on the stand-in rig (${rig.length} lights, ${eligibleIds.length} eligible), ${line}`)
console.log(`pulse lock pass checks: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
