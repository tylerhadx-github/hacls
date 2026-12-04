/**
 * Real-song run of the Show Director (not a check, no assertions): feeds a real analyzer response for Carol of the Bells through the
 * Director on the ADR-010 target rig (3 fast strips, 1 LIFX lamp, 3 cloud lamps, 2 plugs) and prints, per intent, what it picked, the
 * explanation, the scores, the call numbers and the time it took. No Home Assistant, no hardware, no network.
 *
 *   node scripts/check-installation.mjs scripts/director.run.ts
 *   $env:DIRECTOR_ANALYSIS = 'C:\path\to\analysis.json'     # another analysis (default: C:\Windows\Temp\pulselock-s4\s3-carol-v2.json)
 *   $env:DIRECTOR_STRIPS = '2'                              # fewer strips (default 3)
 */
import fs from 'node:fs'
import { COLOR_THEMES, LightType, type Light } from '../src/types/models'
import { deriveSections, labelSections, sectionsAreUsable, splitSectionsByPhrase, type ShowSection } from '../src/services/songStructure'
import {
  DIRECTOR_INTENTS, evaluateDirectorPool, explainDirectorPick, extractRigProfile, extractSongProfile, nextDirectorRank, pickFromPool, rankCandidatesForIntent,
  directorSubScores, type DirectorIntent,
} from '../src/services/showDirector'

const file = process.env.DIRECTOR_ANALYSIS ?? 'C:\\Windows\\Temp\\pulselock-s4\\s3-carol-v2.json'
if (!fs.existsSync(file)) {
  console.log(`No analysis at ${file}; set DIRECTOR_ANALYSIS. Nothing to run.`)
  process.exit(0)
}
const analysis = JSON.parse(fs.readFileSync(file, 'utf8'))
const { duration, bpm, timeline, onsets } = analysis
console.log(`analysis: ${file}\nsong: ${duration.toFixed(1)} s, ${bpm} BPM, ${onsets.length} onsets`)

const detected = (analysis.sections as Array<{ startTime: number; endTime: number; sectionType: string }>)
  .filter(s => s.endTime > s.startTime).sort((a, b) => a.startTime - b.startTime).map(s => ({ startTime: s.startTime, endTime: s.endTime, sectionType: s.sectionType }))
const sections: ShowSection[] = sectionsAreUsable(detected, duration)
  ? labelSections(timeline, splitSectionsByPhrase(detected, timeline, bpm, duration))
  : labelSections(timeline, splitSectionsByPhrase(deriveSections(timeline, duration), timeline, bpm, duration))

const goveeScenes = ['Twinkle', 'Candlelight', 'Snowflake', 'Energetic', 'Breathe', 'Crossing', 'Christmas']
const rig: Light[] = []
const add = (name: string, type: LightType, x: number, extra: Partial<Light> = {}) => {
  const k = rig.length + 1
  rig.push({ id: `rig-${k}`, name, type, position: { x: 40 + k * 30, y: 80 }, position3d: { x, y: 2, z: 0 }, entityId: `${type === LightType.GeenioSocket ? 'switch' : 'light'}.rig_${k}`, ...extra })
}
const strip = { hasSegments: true, segmentCount: 10, supportedEffects: goveeScenes, supportedMusicModes: ['Energic', 'Rhythm'] }
const stripNames = ['Roof H6176 2', 'Driveway H6175', 'Underglow H6176 3']
const strips = Math.max(0, Math.min(3, Number(process.env.DIRECTOR_STRIPS ?? 3)))
for (let i = 0; i < strips; i++) add(stripNames[i], LightType.GoveeStrip, 1 + i * 3, { ...strip, musicModeEntityId: `select.rig_${i}_music_mode` })
add('Green Lamp', LightType.LifxBulb, 9, { supportedEffects: ['colorloop', 'pulse', 'morph', 'flame'] })
for (const name of ['Downstairs', 'Deer Lamp', 'Den Lamp']) add(name, LightType.GoveeBulb, 10, { supportedEffects: goveeScenes })
for (let i = 0; i < 2; i++) add(`Plug ${i + 1}`, LightType.GeenioSocket, 11)

const input = { analysis, sections, lights: rig, sceneAllowlists: {} }
const song = extractSongProfile(analysis, sections)
console.log('\nsong profile:', JSON.stringify(song))
console.log('rig profile:', JSON.stringify({ ...extractRigProfile(rig), pianoKeys: undefined }))

let t0 = performance.now()
const pool = evaluateDirectorPool(input, { useCache: false })
const cold = performance.now() - t0
t0 = performance.now()
const again = evaluateDirectorPool(input)
void again
const second = performance.now() - t0
t0 = performance.now()
evaluateDirectorPool(input)
const warm = performance.now() - t0
console.log(`\npool: ${pool.candidates.length} candidates, cold ${cold.toFixed(0)} ms (${(cold / pool.candidates.length).toFixed(0)} ms each), cached ${warm.toFixed(2)} ms (first cached build ${second.toFixed(0)} ms)`)
console.log('slot  feasible theme              dens   var  concept     pulse(scope/band/route/ceil/grid)        calls local/ceil  react hit%(base) dark%  cv   hues  rejected')
for (const c of pool.candidates) {
  const p = c.settings.pulseLock
  const pulse = p.enabled ? `${p.scope}/${p.band}/${p.bandRouting ?? 'off'}/${p.highCeiling ? 'hi' : 'std'}/${p.allowBeatGrid ? 'grid' : '-'}` : 'off'
  console.log(`${c.slot.padEnd(5)} ${String(c.feasible).padEnd(8)} ${c.settings.themeName.padEnd(18)} ${c.settings.density.padEnd(6)} ${c.settings.variation}    ${c.settings.visualConcept.padEnd(11)} ${pulse.padEnd(40)} ${String(c.calls).padStart(5)} ${String(c.localCalls).padStart(5)}/${String(c.localCeiling).padEnd(5)} ${String(c.reactivity).padStart(4)}  ${(c.hitRate * 100).toFixed(1).padStart(5)}(${(c.hitBaseline * 100).toFixed(1)}) ${(c.darkGapShare * 100).toFixed(1).padStart(5)} ${c.burstCv.toFixed(2)} ${c.huesMax}     ${c.rejectedBy.join(',')}${c.concept ? `  piano rho ${c.concept.rho} cov ${c.concept.coverageMean} cued ${c.concept.cuedShare}` : ''}`)
}
for (const intent of DIRECTOR_INTENTS as readonly DirectorIntent[]) {
  console.log(`\n=== ${intent}`)
  const ranked = rankCandidatesForIntent(pool, intent)
  ranked.forEach((r, i) => console.log(`  #${i + 1} ${r.candidate.slot} ${r.candidate.settings.themeName} ${r.candidate.settings.density} v${r.candidate.settings.variation} ${r.candidate.settings.visualConcept} score ${r.score} calls ${r.candidate.calls} ${JSON.stringify(Object.fromEntries(Object.entries(directorSubScores(r.candidate, pool, intent)).map(([k, v]) => [k, Math.round(v * 100) / 100])))}`))
  const pick = pickFromPool(pool, intent, 0)
  console.log(`  pick: ${pick.candidate.slot}, ${pick.rankIndex + 1} of ${pick.candidateCount}, score ${pick.score}`)
  for (const [k, v] of Object.entries(explainDirectorPick(pool, pick.candidate, intent))) console.log(`    ${k}: ${v}`)
  let r = 0
  const order: string[] = []
  for (let i = 0; i < pick.candidateCount; i++) { order.push(pickFromPool(pool, intent, r).candidate.slot); r = nextDirectorRank(r, pick.candidateCount) }
  console.log(`  Try another order: ${order.join(' -> ')} -> (wraps)`)
}
void COLOR_THEMES
