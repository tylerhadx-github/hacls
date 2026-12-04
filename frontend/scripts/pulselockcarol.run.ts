/**
 * Real-song run of the Pulse Lock pass (not a check, no assertions): feeds a real analyzer response (the JSON that
 * `POST /api/audio/analyze` returns for a song) through the designer's planner on the 15-light stand-in rig and prints
 * what pulsed, how well the pulses line up with the real onsets, and the call counts.
 *
 *   $env:PULSE_ANALYSIS = 'C:\path\to\analysis.json'; node scripts/check-installation.mjs scripts/pulselockcarol.run.ts
 *
 * No network, no Home Assistant, no hardware.
 */
import fs from 'node:fs'
import { YamlGenerator } from '../src/services/yamlGenerator'
import { countLaneCalls, countServiceCalls } from '../src/services/showCallEstimate'
import { planShowDetailed } from '../src/services/planShow'
import { DEFAULT_PULSE_LOCK_SETTINGS, summarizePulseLock, type PulseLockSettings } from '../src/services/pulseLock'
import { deriveSections, labelSections, sectionsAreUsable, splitSectionsByPhrase } from '../src/services/songStructure'
import { COLOR_THEMES, LightType, type Effect, type ExportConfig, type Light } from '../src/types/models'

const file = process.env.PULSE_ANALYSIS
if (!file) throw new Error('Set PULSE_ANALYSIS to an analyzer response JSON file')
const analysis = JSON.parse(fs.readFileSync(file, 'utf8'))
const { duration, bpm, timeline, onsets } = analysis
// the designer's detectedShowSections: usable detected sections, else derived ones, then 8-bar phrase splitting and grouping
const detected = (analysis.sections as Array<{ startTime: number; endTime: number; sectionType: string }>)
  .filter(s => s.endTime > s.startTime)
  .sort((a, b) => a.startTime - b.startTime)
  .map(s => ({ startTime: s.startTime, endTime: s.endTime, sectionType: s.sectionType }))
const sections = sectionsAreUsable(detected, duration)
  ? labelSections(timeline, splitSectionsByPhrase(detected, timeline, bpm, duration))
  : labelSections(timeline, splitSectionsByPhrase(deriveSections(timeline, duration), timeline, bpm, duration))

const goveeScenes = ['Twinkle', 'Candlelight', 'Snowflake', 'Energetic', 'Breathe', 'Crossing', 'Christmas']
const rig: Light[] = []
const addRig = (type: LightType, extra: Partial<Light> = {}) => {
  const k = rig.length + 1
  rig.push({ id: `rig-${k}`, name: `Rig ${k}`, type, position: { x: 40 + k * 30, y: 80 }, entityId: `${type === LightType.GeenioSocket ? 'switch' : 'light'}.rig_${k}`, ...extra })
}
for (let i = 0; i < 3; i++) addRig(LightType.GoveeStrip, { hasSegments: true, segmentCount: 10, supportedEffects: goveeScenes, musicModeEntityId: `select.rig_strip_${i}_music_mode`, supportedMusicModes: ['Energic', 'Rhythm'] })
addRig(LightType.GoveeStripWhite)
for (let i = 0; i < 3; i++) addRig(LightType.LifxBulb, { supportedEffects: ['colorloop', 'pulse', 'morph', 'flame'] })
for (let i = 0; i < 3; i++) addRig(LightType.GoveeBulb, { supportedEffects: goveeScenes })
for (let i = 0; i < 5; i++) addRig(LightType.GeenioSocket)

const advent = COLOR_THEMES.find(t => t.name === 'Advent')!
const CONFIG: ExportConfig = { mqttTopic: 'fixture/topic', scriptName: 'Carol Run', transitionSpeed: 0.3 }
const exportCount = (effects: Effect[], groupCalls: boolean) =>
  countServiceCalls(new YamlGenerator().generateScriptOnly(rig, effects, { ...CONFIG, groupCalls }, duration))

/** Calls of the two-lane export (ADR-009): fast lane, slow lane, coordinator, total. */
const laneCounts = (effects: Effect[]) => {
  const c = countLaneCalls(new YamlGenerator().generateTwoLaneScripts(rig, effects, CONFIG, duration))
  return `fast ${c.fast} + slow ${c.slow} + coordinator ${c.coordinator} = ${c.total}`
}

const onsetTimes: number[] = onsets.map((o: { time: number }) => o.time).sort((a: number, b: number) => a - b)
const nearest = (t: number) => {
  let lo = 0
  let hi = onsetTimes.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (onsetTimes[mid] < t) lo = mid + 1
    else hi = mid
  }
  return Math.min(Math.abs(onsetTimes[lo] - t), Math.abs((onsetTimes[lo - 1] ?? Infinity) - t))
}
const pct = (list: number[], q: number) => (list.length ? list[Math.min(list.length - 1, Math.ceil(q * list.length) - 1)] : NaN)

let n = 0
const run = (variation: number, pulse: PulseLockSettings | undefined) => {
  n = 0
  return planShowDetailed({
    lights: rig, timeline, sections, bpm, duration, theme: advent, density: 'sparse', premade: true,
    variation, allowDeviceEffects: false, pulseLock: pulse, onsets, newId: () => `plan_${++n}`,
  })
}
const on = (extra: Partial<PulseLockSettings> = {}): PulseLockSettings => ({ ...DEFAULT_PULSE_LOCK_SETTINGS, enabled: true, scope: 'all', ...extra })

console.log(`song: ${duration.toFixed(1)} s, ${bpm} BPM, ${timeline.length} timeline points, ${onsets.length} onsets, ${sections.length} designer sections`)
const base = run(1, undefined)
console.log(`without pulses: ${base.effects.length} cues, ${exportCount(base.effects, false)} calls ungrouped, ${exportCount(base.effects, true)} grouped; two-lane: ${laneCounts(base.effects)}`)

const scenarios: Array<[string, number, PulseLockSettings]> = [
  ['v1 scope=all ceiling 300', 1, on()],
  ['v1 scope=peaks (default scope) ceiling 300', 1, on({ scope: 'peaks' })],
  ['v1 scope=all ceiling 600 (opt-in)', 1, on({ highCeiling: true })],
  ['v2 scope=all ceiling 300', 2, on()],
  ['v2 scope=all ceiling 600', 2, on({ highCeiling: true })],
  ['v3 scope=all ceiling 300', 3, on()],
  ['v3 scope=all ceiling 600', 3, on({ highCeiling: true })],
  ['v1 scope=all, ceiling 600, without the white strip (rig-4)', 1, on({ highCeiling: true, lightIds: ['rig-1', 'rig-2', 'rig-3', 'rig-5', 'rig-6', 'rig-7'] })],
  ['v1 scope=all, band=mid, ceiling 600', 1, on({ band: 'mid', highCeiling: true })],
  ['v1 scope=all, band=bass, ceiling 600', 1, on({ band: 'bass', highCeiling: true })],
  ['v1 scope=all, band=high, ceiling 600', 1, on({ band: 'high', highCeiling: true })],
]
for (const [label, variation, settings] of scenarios) {
  const { effects, pulse } = run(variation, settings)
  const flashTimes = [...new Set(effects.filter(e => e.parameters.pulseFlash).map(e => e.startTime))].sort((a, b) => a - b)
  const errors = flashTimes.map(nearest).sort((a, b) => a - b)
  const within = (ms: number) => (errors.length ? (errors.filter(e => e <= ms / 1000).length / errors.length) * 100 : NaN)
  console.log(`\n=== ${label}`)
  console.log(`pulses: ${pulse!.pulsesFound} found, ${pulse!.pulsesGated} half-rate gated, ${pulse!.pulsesDropped} dropped by budget, ${pulse!.pulsesKept} written (${pulse!.pulsesUnplaced} unplaced); style ${pulse!.style}; flash cues ${pulse!.flashCues}`)
  console.log(`calls: ${pulse!.callsBaseGrouped} base grouped -> ${exportCount(effects, true)} grouped (${exportCount(effects, false)} ungrouped), ceiling ${pulse!.ceiling}; steps: ${pulse!.budgetSteps.join('; ') || 'none'}`)
  console.log(`two-lane: ${laneCounts(effects)}`)
  console.log(`alignment of ${errors.length} flashes to the nearest real onset: median ${(pct(errors, 0.5) * 1000).toFixed(1)} ms, p95 ${(pct(errors, 0.95) * 1000).toFixed(1)} ms, within 15 ms ${within(15).toFixed(0)}%, within 35 ms ${within(35).toFixed(0)}%`)
  for (const s of pulse!.sections) {
    console.log(`  ${String(s.index).padStart(2)} ${s.label.padEnd(10)} ${s.startTime.toFixed(1).padStart(6)}-${s.endTime.toFixed(1).padEnd(6)} ${s.tier.padEnd(6)} ${s.status.padEnd(14)} ${s.source.padEnd(8)} conf ${s.confidence.toFixed(2)} found ${String(s.pulsesFound).padStart(3)} kept ${String(s.pulsesKept).padStart(3)} ${s.reason}`)
  }
  if (label.startsWith('v1 scope=all ceiling 300')) for (const line of summarizePulseLock(pulse!)) console.log(`  > ${line}`)
}
