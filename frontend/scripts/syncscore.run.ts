/**
 * Real-song run of the sync score (not a check, no assertions): plans a show for a real analyzer response on the 15-light
 * stand-in rig with Pulse Lock off and on, and prints the scores side by side. No network, no Home Assistant, no hardware.
 *
 *   node scripts/check-installation.mjs scripts/syncscore.run.ts
 *   $env:SYNC_ANALYSIS = 'C:\path\to\analysis.json'; $env:SYNC_TOLERANCE_MS = '60'; node scripts/check-installation.mjs scripts/syncscore.run.ts
 *
 * Default analysis: C:\Windows\Temp\pulselock-s4\s3-carol.json (the offline Carol fixture); exits quietly if it is missing.
 * `SYNC_NO_BEATS=1` scores precision against onsets only (the reference-clip numbers in docs/delivery/reference-analysis.md use that).
 * `SYNC_JSON=<file>` also writes the full results as JSON (for the docs).
 */
import fs from 'node:fs'
import { planShowDetailed } from '../src/services/planShow'
import { DEFAULT_PULSE_LOCK_SETTINGS, pulseCallCeiling, type PulseLockSettings } from '../src/services/pulseLock'
import { cuesInShow } from '../src/services/lightsInShow'
import { beatTimesFromTimeline, formatSyncScore, latencyAllowanceForLights, roundResult, scoreShowSync, type SyncScoreOptions, type SyncScoreResult } from '../src/services/showSyncScore'
import { deriveSections, labelSections, sectionsAreUsable, splitSectionsByPhrase } from '../src/services/songStructure'
import { COLOR_THEMES, LightType, type Light } from '../src/types/models'

const file = process.env.SYNC_ANALYSIS ?? 'C:\\Windows\\Temp\\pulselock-s4\\s3-carol.json'
if (!fs.existsSync(file)) {
  console.log(`No analysis at ${file}; set SYNC_ANALYSIS to an analyzer response JSON. Nothing to run.`)
  process.exit(0)
}
const toleranceSec = Number(process.env.SYNC_TOLERANCE_MS ?? 60) / 1000
const analysis = JSON.parse(fs.readFileSync(file, 'utf8'))
const { duration, bpm, timeline, onsets } = analysis
const detected = (analysis.sections as Array<{ startTime: number; endTime: number; sectionType: string }>)
  .filter(s => s.endTime > s.startTime)
  .sort((a, b) => a.startTime - b.startTime)
  .map(s => ({ startTime: s.startTime, endTime: s.endTime, sectionType: s.sectionType }))
const sections = sectionsAreUsable(detected, duration)
  ? labelSections(timeline, splitSectionsByPhrase(detected, timeline, bpm, duration))
  : labelSections(timeline, splitSectionsByPhrase(deriveSections(timeline, duration), timeline, bpm, duration))

// the same 15-light stand-in rig as pulselockcarol.run.ts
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
const beats = process.env.SYNC_NO_BEATS ? [] : beatTimesFromTimeline(timeline)

let n = 0
const plan = (pulse: PulseLockSettings | undefined) => {
  n = 0
  return planShowDetailed({
    lights: rig, timeline, sections, bpm, duration, theme: advent, density: 'sparse', premade: true,
    variation: 1, allowDeviceEffects: false, pulseLock: pulse, onsets, newId: () => `plan_${++n}`,
  })
}
const on = (extra: Partial<PulseLockSettings> = {}): PulseLockSettings => ({ ...DEFAULT_PULSE_LOCK_SETTINGS, enabled: true, scope: 'all', ...extra })

const scoreOf = (cues: ReturnType<typeof plan>['effects'], extra: SyncScoreOptions = {}): SyncScoreResult =>
  scoreShowSync({
    cues: cuesInShow(cues, rig), lights: rig, onsets, beats, duration, sections,
    options: { toleranceSec, ...extra },
  })

console.log(`song: ${duration.toFixed(1)} s, ${bpm} BPM, ${onsets.length} onsets, ${beats.length} beats, ${sections.length} sections, window +/-${Math.round(toleranceSec * 1000)} ms`)
// the real shared call ceilings of this song (pulseCallCeiling, Sparse density): standard and the opt-in high one
const standardCeiling = pulseCallCeiling(duration, 'sparse', false)
const highCeiling = pulseCallCeiling(duration, 'sparse', true)
console.log(`Pulse Lock call ceilings for this song (Sparse): standard ${standardCeiling}, high ${highCeiling}`)
const scenarios: Array<[string, PulseLockSettings | undefined]> = [
  ['Pulse Lock off', undefined],
  [`Pulse Lock on (scope peaks, the default scope, standard ceiling ${standardCeiling})`, on({ scope: 'peaks' })],
  [`Pulse Lock on (scope all, standard ceiling ${standardCeiling})`, on()],
  [`Pulse Lock on (scope all, high ceiling ${highCeiling})`, on({ highCeiling: true })],
]
const shortNames = ['off', 'on: peaks std', 'on: all std', 'on: all high']
const slowAllowance = latencyAllowanceForLights(rig)
const results: Record<string, { strict: SyncScoreResult; withAllowance: SyncScoreResult }> = {}
for (const [label, settings] of scenarios) {
  const { effects } = plan(settings)
  results[label] = { strict: scoreOf(effects), withAllowance: scoreOf(effects, { latencyAllowanceByLight: slowAllowance }) }
  console.log(`\n=== ${label}`)
  for (const line of formatSyncScore(results[label].strict)) console.log(`  ${line}`)
  console.log('  with the slow-light latency allowance (360 ms for LIFX, cloud and relay lights):')
  console.log(`  ${formatSyncScore(results[label].withAllowance).slice(0, 4).join('\n  ')}`)
  for (const v of results[label].strict.verdicts) console.log(`  > ${v}`)
}

const cell = (v: string) => v.padEnd(16)
console.log('\nside by side (strict window, no allowance):')
const rows: Array<[string, (r: SyncScoreResult) => string]> = [
  ['reactivity', r => `${r.reactivity}`],
  ['hit rate', r => `${(r.hit.rate * 100).toFixed(1)}%`],
  ['hit baseline', r => `${(r.hit.baseline * 100).toFixed(1)}%`],
  ['hit lift (pp)', r => `${(r.hit.lift * 100).toFixed(1)}`],
  ['precision', r => `${(r.precision.rate * 100).toFixed(1)}%`],
  ['prec. baseline', r => `${(r.precision.baseline * 100).toFixed(1)}%`],
  ['prec. lift (pp)', r => `${(r.precision.lift * 100).toFixed(1)}`],
  ['burstiness CV', r => r.burstiness.cv.toFixed(2)],
  ['dark gaps %', r => r.gaps.darkGapPct.toFixed(1)],
  ['all dark %', r => (r.gaps.allDarkShare * 100).toFixed(1)],
  ['max hues/sect.', r => `${r.hues.max}`],
  ['cues', r => `${r.counts.cues}`],
  ['onset-like chg', r => `${r.counts.onsetLikeChanges}`],
]
console.log(`${'metric'.padEnd(16)}${shortNames.map(cell).join('')}`)
for (const [name, get] of rows) console.log(`${name.padEnd(16)}${scenarios.map(([l]) => cell(get(results[l].strict))).join('')}`)
console.log(`${'hit @360ms-slow'.padEnd(16)}${scenarios.map(([l]) => cell(`${(results[l].withAllowance.hit.rate * 100).toFixed(1)}% (+${(results[l].withAllowance.hit.lift * 100).toFixed(1)})`)).join('')}`)

if (process.env.SYNC_JSON) {
  fs.writeFileSync(process.env.SYNC_JSON, JSON.stringify(roundResult(results), null, 1))
  console.log(`\nwrote ${process.env.SYNC_JSON}`)
}
