/**
 * Real-song run of the `piano_keys` concept (not a check, no assertions): feeds a real analyzer response for Carol of
 * the Bells through the planner and the concept, and prints, for the solo-piano intro (10.5 - 20.2 s): the note -> light
 * sequence, the pitch-order rho, key coverage, the share of confident notes that got a flash, the call counts, and the
 * sync score of the show with and without the concept. No Home Assistant, no hardware. The only network use is the optional
 * refresh of the fixture from the LOCAL analyzer backend (http://localhost:5000).
 *
 *   node scripts/check-installation.mjs scripts/concepts.run.ts
 *   $env:CONCEPTS_REFRESH = '1'; node scripts/check-installation.mjs scripts/concepts.run.ts   # re-analyse songs/Carol_of_the_Bells.mp3 into ...\s3-carol-v2.json first
 *   $env:CONCEPTS_ANALYSIS = 'C:\path\to\analysis.json'                                          # use another analysis
 *
 * Analysis used: CONCEPTS_ANALYSIS, else C:\Windows\Temp\pulselock-s4\s3-carol-v2.json when it has `pitchConfidence`, else
 * the older s3-carol.json (pitchHz only). Slice 1b: the concept runs through the REAL planner (`planShowDetailed` with `visualConcept: 'piano_keys'`)
 * and the real exporter (grouped); there are no stand-ins. Compared against the same plan with the concept off.
 */
import fs from 'node:fs'
import path from 'node:path'
import { YamlGenerator } from '../src/services/yamlGenerator'
import { countServiceCalls } from '../src/services/showCallEstimate'
import { planShowDetailed } from '../src/services/planShow'
import { DEFAULT_PULSE_LOCK_SETTINGS, pulseSectionTiers } from '../src/services/pulseLock'
import { cuesInShow } from '../src/services/lightsInShow'
import { scoreShowSync, type SyncScoreResult } from '../src/services/showSyncScore'
import { deriveSections, labelSections, sectionsAreUsable, splitSectionsByPhrase, type ShowSection } from '../src/services/songStructure'
import { COLOR_THEMES, LightType, type Effect, type ExportConfig, type Light } from '../src/types/models'
import { summarizeVisualConcept } from '../src/services/visualConceptPass'
import { scorePianoKeys, type PianoKeysMetrics } from '../src/services/visualConceptMetrics'

const TEMP = 'C:\\Windows\\Temp\\pulselock-s4'
const V1 = path.join(TEMP, 's3-carol.json')
const V2 = path.join(TEMP, 's3-carol-v2.json')
const SONG = path.resolve(process.cwd(), '..', 'songs', 'Carol_of_the_Bells.mp3')
const BACKEND = 'http://localhost:5000/api/audio/analyze'
const FROM = 10.5
const TO = 20.2

if (process.env.CONCEPTS_REFRESH) {
  const form = new FormData()
  form.append('file', new Blob([fs.readFileSync(SONG)]), 'Carol_of_the_Bells.mp3')
  const response = await fetch(BACKEND, { method: 'POST', body: form })
  if (!response.ok) throw new Error(`analyze failed: ${response.status}`)
  fs.writeFileSync(V2, Buffer.from(await response.arrayBuffer()))
  console.log(`refreshed ${V2} from ${BACKEND}`)
}
const hasConfidence = (file: string) => {
  if (!fs.existsSync(file)) return false
  const a = JSON.parse(fs.readFileSync(file, 'utf8'))
  return Array.isArray(a.onsets) && a.onsets.some((o: { pitchConfidence?: number }) => typeof o.pitchConfidence === 'number')
}
const file = process.env.CONCEPTS_ANALYSIS ?? (hasConfidence(V2) ? V2 : V1)
if (!fs.existsSync(file)) {
  console.log(`No analysis at ${file}; set CONCEPTS_ANALYSIS or CONCEPTS_REFRESH=1. Nothing to run.`)
  process.exit(0)
}
const analysis = JSON.parse(fs.readFileSync(file, 'utf8'))
const { duration, bpm, timeline, onsets } = analysis as { duration: number; bpm: number; timeline: Array<{ time: number; beat: boolean; bass: number; mid: number; high: number; volume: number }>; onsets: Array<{ time: number; strength: number; pitchHz: number; pitchConfidence?: number; bassStrength?: number; midStrength?: number; highStrength?: number }> }
console.log(`analysis: ${file}`)
console.log(`song: ${duration.toFixed(1)} s, ${bpm} BPM, ${onsets.length} onsets, ${onsets.filter(o => typeof o.pitchConfidence === 'number').length} with pitchConfidence`)

// the designer's sections: usable detected ones, else derived; then 8-bar phrase splitting and grouping
const detected = (analysis.sections as Array<{ startTime: number; endTime: number; sectionType: string }>)
  .filter(s => s.endTime > s.startTime)
  .sort((a, b) => a.startTime - b.startTime)
  .map(s => ({ startTime: s.startTime, endTime: s.endTime, sectionType: s.sectionType }))
const sections: ShowSection[] = sectionsAreUsable(detected, duration)
  ? labelSections(timeline, splitSectionsByPhrase(detected, timeline, bpm, duration))
  : labelSections(timeline, splitSectionsByPhrase(deriveSections(timeline, duration), timeline, bpm, duration))
const tiers = pulseSectionTiers(sections, timeline)
const clock = (t: number) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`
console.log(`designer sections: ${sections.length}; around the intro:`)
sections.forEach((s, i) => {
  if (s.endTime > 4 && s.startTime < 30) console.log(`  ${String(i).padStart(2)} ${(s.label ?? s.sectionType).padEnd(10)} ${s.startTime.toFixed(1).padStart(6)}-${s.endTime.toFixed(1).padEnd(6)} ${tiers[i].padEnd(6)} group ${s.groupId}`)
})

// the ADR-010 target rig: 3 fast strips (left to right), 1 slow LIFX lamp, 3 cloud lamps, 2 plugs
const goveeScenes = ['Twinkle', 'Candlelight', 'Snowflake', 'Energetic', 'Breathe', 'Crossing', 'Christmas']
const rig: Light[] = []
const add = (name: string, type: LightType, x: number, extra: Partial<Light> = {}) => {
  const k = rig.length + 1
  rig.push({ id: `rig-${k}`, name, type, position: { x: 40 + k * 30, y: 80 }, position3d: { x, y: 2, z: 0 }, entityId: `${type === LightType.GeenioSocket ? 'switch' : 'light'}.rig_${k}`, ...extra })
}
const strip = { hasSegments: true, segmentCount: 10, supportedEffects: goveeScenes, supportedMusicModes: ['Energic', 'Rhythm'] }
add('Roof H6176 2', LightType.GoveeStrip, 1, { ...strip, musicModeEntityId: 'select.rig_roof_music_mode' })
add('Driveway H6175', LightType.GoveeStrip, 4, { ...strip, musicModeEntityId: 'select.rig_driveway_music_mode' })
add('Underglow H6176 3', LightType.GoveeStrip, 7, { ...strip, musicModeEntityId: 'select.rig_underglow_music_mode' })
add('Green Lamp', LightType.LifxBulb, 9, { supportedEffects: ['colorloop', 'pulse', 'morph', 'flame'] })
for (const name of ['Downstairs', 'Deer Lamp', 'Den Lamp']) add(name, LightType.GoveeBulb, 10, { supportedEffects: goveeScenes })
for (let i = 0; i < 2; i++) add(`Plug ${i + 1}`, LightType.GeenioSocket, 11)
const nameOf = new Map(rig.map(l => [l.id, l.name]))

const advent = COLOR_THEMES.find(t => t.name === 'Advent')!
const CONFIG: ExportConfig = { mqttTopic: 'fixture/topic', scriptName: 'Carol Run', transitionSpeed: 0.3 }

const names = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']
const noteName = (hz: number) => {
  const midi = Math.round(69 + 12 * Math.log2(hz / 440))
  return `${names[((midi % 12) + 12) % 12]}${Math.floor(midi / 12) - 1}`
}

/** The real planner, with and without the concept, on the given sections. */
const plan = (secs: ShowSection[], visualConcept: 'off' | 'piano_keys') => {
  let n = 0
  return planShowDetailed({
    lights: rig, timeline, sections: secs, bpm, duration, theme: advent, density: 'sparse', premade: true,
    variation: 1, allowDeviceEffects: false, pulseLock: DEFAULT_PULSE_LOCK_SETTINGS, onsets, visualConcept, newId: () => `plan_${++n}`,
  })
}
/** Calls of the single exported script, grouped as the exporter groups (the real exporter, no stand-ins). */
const exportScript = (effects: Effect[]) => new YamlGenerator().generateScriptOnly(rig, effects, { ...CONFIG, groupCalls: true }, duration)
const exportCalls = (effects: Effect[]) => countServiceCalls(exportScript(effects))

const scoreWindow = (effects: Effect[]): SyncScoreResult =>
  scoreShowSync({
    cues: cuesInShow(effects.filter(e => e.startTime >= FROM && e.startTime < TO), rig).map(e => ({ ...e, startTime: e.startTime - FROM, endTime: Math.min(e.endTime, TO) - FROM })),
    lights: rig,
    onsets: onsets.filter(o => o.time >= FROM && o.time < TO).map(o => ({ time: o.time - FROM, strength: o.strength })),
    duration: TO - FROM,
    sections: [{ startTime: 0, endTime: TO - FROM, label: 'piano intro' }],
    options: { toleranceSec: 0.06 },
  })
const scoreSong = (effects: Effect[], secs: ShowSection[]): SyncScoreResult =>
  scoreShowSync({ cues: cuesInShow(effects, rig), lights: rig, onsets, duration, sections: secs, options: { toleranceSec: 0.06 } })
const fmt = (r: SyncScoreResult) =>
  `reactivity ${r.reactivity}, hit ${(r.hit.rate * 100).toFixed(1)}% (baseline ${(r.hit.baseline * 100).toFixed(1)}%, lift ${(r.hit.lift * 100).toFixed(1)} pp), precision ${(r.precision.rate * 100).toFixed(1)}% (lift ${(r.precision.lift * 100).toFixed(1)} pp), burst CV ${r.burstiness.cv.toFixed(2)}, dark gaps ${r.gaps.darkGapPct.toFixed(1)}%, cues ${r.counts.cues}, changes ${r.counts.onsetLikeChanges}`

// the same intro as ONE section a user (or a future analyzer) sets on the piano passage
const alignedSections = (): ShowSection[] => {
  const out: ShowSection[] = []
  for (const s of sections) {
    if (s.endTime <= FROM || s.startTime >= TO) out.push(s)
    else {
      if (s.startTime < FROM) out.push({ ...s, endTime: FROM })
      if (s.endTime > TO) out.push({ ...s, startTime: TO })
    }
  }
  out.push({ startTime: FROM, endTime: TO, sectionType: 'verse', label: 'Piano intro', groupId: 9000 } as ShowSection)
  return out.sort((a, b) => a.startTime - b.startTime)
}

interface Scenario { label: string; secs: ShowSection[] }
const scenarios: Scenario[] = [
  { label: `designer sections (as the designer cuts the song)`, secs: sections },
  { label: `one section on the piano passage ${FROM}-${TO} s`, secs: alignedSections() },
]
let primary: { label: string; planned: ReturnType<typeof plan>; stageIds: string[] } | null = null
for (const scenario of scenarios) {
  const off = plan(scenario.secs, 'off')
  const on = plan(scenario.secs, 'piano_keys')
  const report = on.concept
  console.log(`\n=== ${scenario.label}`)
  if (!report) { console.log('no concept report'); continue }
  for (const line of summarizeVisualConcept(report)) console.log(`  ${line}`)
  const stageIds = report.stage.map(s => s.lightId)
  const conceptCues = on.effects.filter(e => e.parameters.visualConcept)
  const flashes = conceptCues.filter(e => e.parameters.pulseFlash)
  const metrics: PianoKeysMetrics = scorePianoKeys({
    onsets, effects: conceptCues, stageLightIds: stageIds, from: FROM, to: TO,
    sections: scenario.secs.map(s => ({ startTime: s.startTime, endTime: s.endTime, label: s.label })),
  })
  console.log(`  sections: ${report.sections.map(s => `${s.label} ${s.startTime.toFixed(1)}-${s.endTime.toFixed(1)} ${s.tier} ${s.status} mode ${s.mode}${s.fallback ? ` FALLBACK(${s.fallbackReason})` : ''} registers ${s.registersUsed}/${s.registers}`).filter(x => /^Piano|^(intro|verse|chorus|build|bridge|outro)/i.test(x)).slice(0, 6).join(' | ')}`)
  console.log(`  concept cues ${conceptCues.length} (${flashes.length} flashes), dropped ${JSON.stringify(report.droppedBy)}`)
  console.log(`  window ${FROM}-${TO} s: ${metrics.notes.inWindow} onsets, ${metrics.notes.confident} confident, ${metrics.notes.flashes} flashes; rho ${metrics.rho ?? 'n/a'} (target 0.70, n=${metrics.rhoNotes}); coverage ${metrics.coverage.mean === null ? 'n/a' : (metrics.coverage.mean * 100).toFixed(0) + '%'} (overall ${(metrics.coverage.overall * 100).toFixed(0)}%); confident notes cued ${metrics.cuedShare === null ? 'n/a' : (metrics.cuedShare * 100).toFixed(1) + '%'}; pass ${metrics.pass}`)
  console.log(`  verdict: ${metrics.verdict}`)
  console.log(`  exported calls (grouped): without ${exportCalls(off.effects)} -> with ${exportCalls(on.effects)}; report says ${report.callsBaseGrouped} -> ${report.callsGrouped} of ceiling ${report.ceiling}`)
  console.log(`  sync (piano window only, strict 60 ms, onsets only):\n     without concept: ${fmt(scoreWindow(off.effects))}\n     with concept:    ${fmt(scoreWindow(on.effects))}`)
  console.log(`  sync (whole song):\n     without concept: ${fmt(scoreSong(off.effects, scenario.secs))}\n     with concept:    ${fmt(scoreSong(on.effects, scenario.secs))}`)
  const nonStrip = conceptCues.filter(e => !stageIds.includes(e.lightId)).length
  console.log(`  concept cues on lights that are not stage strips: ${nonStrip}; Pulse Lock flashes on stage strips inside concept sections: ${on.effects.filter(e => e.parameters.pulseFlash && !e.parameters.visualConcept && stageIds.includes(e.lightId) && report.sections.some(s => s.status === 'played' && e.startTime >= s.startTime && e.startTime < s.endTime)).length}`)
  if (scenario === scenarios[1]) primary = { label: scenario.label, planned: on, stageIds }
}

// the note -> light sequence of the intended use (read back from the cues the real planner wrote)
if (primary) {
  console.log(`\nstage (register order, low to high): ${primary.stageIds.map(id => nameOf.get(id)).join(' < ')}`)
  console.log(`note -> light sequence, ${primary.label}:`)
  const flashes = primary.planned.effects.filter(e => e.parameters.visualConcept && e.parameters.pulseFlash)
  const inWindow = onsets.filter(o => o.time >= FROM && o.time < TO)
  const names = new Map<string, Map<string, number>>()
  for (const o of inWindow) {
    const hit = flashes.filter(f => Math.abs(f.startTime - o.time) < 0.2).sort((a, b) => Math.abs(a.startTime - o.time) - Math.abs(b.startTime - o.time))[0]
    const confident = typeof o.pitchConfidence !== 'number' || o.pitchConfidence >= 0.35
    console.log(`  ${o.time.toFixed(3).padStart(7)} s  ${noteName(o.pitchHz).padEnd(4)} ${String(Math.round(o.pitchHz)).padStart(4)} Hz conf ${o.pitchConfidence?.toFixed(2) ?? '  - '} str ${String(Math.round(o.strength)).padStart(3)}  ->  ${hit ? `${String(nameOf.get(hit.lightId)).padEnd(18)} (key ${primary!.stageIds.indexOf(hit.lightId) + 1}/${primary!.stageIds.length})` : confident ? '(no cue: thinned by the rate limits or half rate)' : '(no cue: pitch not confident)'}`)
    if (hit) {
      const key = noteName(o.pitchHz)
      const m = names.get(key) ?? new Map<string, number>()
      const light = nameOf.get(hit.lightId) ?? hit.lightId
      m.set(light, (m.get(light) ?? 0) + 1)
      names.set(key, m)
    }
  }
  console.log('\nplayed notes by pitch -> light (counts):')
  for (const [note, lights] of [...names].sort((a, b) => a[0].localeCompare(b[0]))) console.log(`  ${note.padEnd(4)} ${[...lights].map(([l, c]) => `${l} x${c}`).join(', ')}`)
}
