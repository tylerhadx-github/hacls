/**
 * Headless checks for the Step 3 "How reactive is this show?" panel model (`src/services/showSyncPanel.ts`) and the wiring
 * of `components/ShowSyncPanel.vue`. Run with `yarn check:syncpanel`. No audio, no network, no Home Assistant, no hardware:
 * synthetic shows in memory, `Math.random` throws. The score itself is proved by `check:syncscore`; this file proves what the
 * panel does with it.
 *
 * What it proves: the panel number and rows are exactly what `scoreShowSync` returns for the same input (it adds none of its
 * own arithmetic); the empty states (no analysis, no lights in the show, no cues, no onsets) say what is missing and give
 * no number; a failing score becomes an error state and never throws; the four rows exist in order with a tone that
 * follows the thresholds; the caption names the limits (the analyzer's onsets, scheduled cue times, not the real lights);
 * the memo key moves with a moved cue, a toggled light, other onsets, sections or global effects and does not move when
 * nothing changed; and (from the component's source text, since a Vue file cannot be bundled here) the component computes
 * nothing while closed, watches the cue array shallowly, reads the store's own stale getter, and is mounted in Step 3.
 */
import fs from 'node:fs'
import path from 'node:path'
import { buildSyncPanel, syncPanelKey, SYNC_PANEL_CAPTION, SYNC_PANEL_TITLE, analysisSignature, lightsSignature, type SyncPanelInput } from '../src/services/showSyncPanel'
import { beatTimesFromTimeline, scoreShowSync } from '../src/services/showSyncScore'
import { EffectType, LightType, type Effect, type Light, type TimelinePoint } from '../src/types/models'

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

// ---------- fixtures ----------
const DURATION = 60
const light = (id: string, type: LightType, extra: Partial<Light> = {}): Light => ({
  id, name: id, type, position: { x: 0, y: 0 }, entityId: `light.${id}`, ...extra,
})
const strip = light('strip', LightType.GoveeStrip)
const lamp = light('lamp', LightType.LifxBulb)
const cloud = light('cloud', LightType.GoveeBulb)
const lights: Light[] = [strip, lamp, cloud]

const rnd = mulberry32(11)
const onsets = (() => {
  const out: Array<{ time: number; strength: number; pitchHz: number }> = []
  for (let t = 1; t < DURATION - 0.5; t += 0.45 + rnd() * 1.1) out.push({ time: Math.round(t * 1000) / 1000, strength: 20 + Math.round(rnd() * 80), pitchHz: 0 })
  return out
})()
const timeline: TimelinePoint[] = Array.from({ length: DURATION * 4 }, (_, i) => ({ time: i * 0.25, beat: i % 2 === 0, bass: 30, mid: 30, high: 30, volume: 30 }))

let id = 0
const RED = { r: 255, g: 0, b: 0 }
const cue = (lightId: string, startTime: number, brightness: number, color = RED): Effect => ({
  id: `c${++id}`, lightId, startTime, endTime: startTime + 0.1, type: EffectType.Color, parameters: { color, brightness },
})
/** A show that flashes the strip on every onset (full, then dim): locked to the music. */
const locked = (): Effect[] => onsets.flatMap(o => [cue('strip', o.time, 100), cue('strip', o.time + 0.12, 20)])
/** The same number of cues, kept away from the onsets: not tied to the music. */
const slow = (): Effect[] => Array.from({ length: 40 }, (_, i) => cue('strip', 0.5 + i * 1.47, i % 2 === 0 ? 100 : 15))

const analysis = (extra: Partial<NonNullable<SyncPanelInput['analysis']>> = {}) => ({ duration: DURATION, timeline, onsets, ...extra })
const input = (cues: Effect[], extra: Partial<SyncPanelInput> = {}): SyncPanelInput => ({ cues, lights, analysis: analysis(), sections: [], globalEffectCount: 0, ...extra })

// ---------- 1. the numbers are the score's numbers ----------
{
  const cues = locked()
  const model = buildSyncPanel(input(cues))
  const direct = scoreShowSync({ cues, lights, onsets: onsets.map(o => ({ time: o.time, strength: o.strength })), beats: beatTimesFromTimeline(timeline), duration: DURATION, sections: [] })
  check('ready: status ready, number equals scoreShowSync for the same input', model.status === 'ready' && model.reactivity === direct.reactivity && direct.reactivity > 0, `${model.reactivity} vs ${direct.reactivity}`)
  check('ready: the headline is the score\'s first verdict and the notes are the rest', model.headline === direct.verdicts[0] && JSON.stringify(model.notes) === JSON.stringify(direct.verdicts.slice(1)))
  check('ready: four rows in order: lift, dead air, burstiness, calls', model.rows.map(r => r.id).join() === 'lift,dead-air,burstiness,calls', model.rows.map(r => r.id).join())
  const byId = Object.fromEntries(model.rows.map(r => [r.id, r]))
  check('rows: hit lift row shows the lift in points and the rate against chance', byId.lift.value === `${direct.hit.lift >= 0 ? '+' : ''}${(direct.hit.lift * 100).toFixed(0)} points`
    && byId.lift.detail.includes(`${(direct.hit.rate * 100).toFixed(0)}%`) && byId.lift.detail.includes(`${(direct.hit.baseline * 100).toFixed(0)}%`), `${byId.lift.value} / ${byId.lift.detail}`)
  check('rows: dead air row shows the dark-gap share', byId['dead-air'].value === `${(direct.gaps.darkGapShare * 100).toFixed(1)}%`, byId['dead-air'].value)
  check('rows: burstiness row shows the CV', byId.burstiness.value === direct.burstiness.cv.toFixed(2), byId.burstiness.value)
  check('rows: calls row lists the transport with calls per second and the ceiling',
    (byId.calls.lines ?? []).length === direct.transports.length && (byId.calls.lines ?? [])[0].startsWith('Local network:') && /busiest light [\d.]+\/s of 20\.0\/s/.test((byId.calls.lines ?? [])[0]), (byId.calls.lines ?? []).join(' | '))
  check('ready: counts reported (cues scored, onsets scored)', model.cues === cues.length && model.onsetsScored === direct.counts.onsetsScored && model.onsetsScored > 0)
  check('ready: deterministic (same input, same model, same key)', JSON.stringify(buildSyncPanel(input(cues))) === JSON.stringify(model))
  check('ready: the caption says what is measured and what is not', /analyzer's onsets/.test(SYNC_PANEL_CAPTION) && /scheduled cue times/.test(SYNC_PANEL_CAPTION) && /not the real lights/.test(SYNC_PANEL_CAPTION)
    && SYNC_PANEL_TITLE === 'How reactive is this show?')
}

// ---------- 2. a locked show beats a loose one, and the tones say so ----------
{
  const good = buildSyncPanel(input(locked()))
  const loose = buildSyncPanel(input(slow()))
  check('compare: the locked show scores above the loose one', (good.reactivity ?? -1) > (loose.reactivity ?? 99), `${good.reactivity} vs ${loose.reactivity}`)
  const lift = (m: typeof good) => m.rows.find(r => r.id === 'lift')!
  check('compare: lift tone is good for the locked show and bad for the loose one', lift(good).tone === 'good' && lift(loose).tone === 'bad', `${lift(good).tone}/${lift(loose).tone}`)
  const dead = (m: typeof good) => m.rows.find(r => r.id === 'dead-air')!
  check('compare: the loose show has more dead air than the locked one', Number.parseFloat(dead(loose).value) > Number.parseFloat(dead(good).value), `${dead(loose).value} vs ${dead(good).value}`)
  check('compare: a verdict tone follows the 40 / 70 bands', ((m: number) => (m >= 70 ? 'good' : m >= 40 ? 'ok' : 'bad'))(good.reactivity ?? 0) === good.tone)
}

// ---------- 3. calls over a transport ceiling ----------
{
  // a cloud bulb told to change every 0.25 s: its ceiling is one command per 2 s
  const burst = Array.from({ length: 40 }, (_, i) => cue('cloud', 1 + i * 0.25, i % 2 === 0 ? 100 : 20))
  const m = buildSyncPanel(input([...locked(), ...burst]))
  const calls = m.rows.find(r => r.id === 'calls')!
  check('calls: a cloud light over its ceiling is flagged (tone bad, "(over)" in its line, named in the detail)',
    calls.tone === 'bad' && (calls.lines ?? []).some(l => l.startsWith('Cloud:') && l.includes('(over)')) && /Cloud/.test(calls.detail), JSON.stringify(calls))
  const ok = buildSyncPanel(input(locked())).rows.find(r => r.id === 'calls')!
  check('calls: the same show without the burst is not flagged', ok.tone === 'good' && !(ok.lines ?? []).some(l => l.includes('(over)')))
}

// ---------- 4. empty, loading-free and error states ----------
{
  const none = buildSyncPanel({ cues: locked(), lights, analysis: null, sections: [] })
  check('no analysis: status, no number, says to analyze a song', none.status === 'no-analysis' && none.reactivity === null && /Analyze a song/.test(none.headline) && none.rows.length === 0)
  check('no analysis: a zero-length analysis is the same state', buildSyncPanel(input(locked(), { analysis: analysis({ duration: 0 }) })).status === 'no-analysis')
  const noCues = buildSyncPanel(input([], { globalEffectCount: 3 }))
  check('no cues: status, no number, says to generate; spatial effects are counted as ignored', noCues.status === 'no-cues' && noCues.reactivity === null && /Generate the show/.test(noCues.headline) && noCues.globalEffectsIgnored === 3)
  const offLights = lights.map(l => ({ ...l, inShow: false }))
  check('no lights in show: status and no number', buildSyncPanel(input(locked(), { lights: offLights })).status === 'no-lights')
  const noOnsets = buildSyncPanel(input(locked(), { analysis: analysis({ onsets: undefined }) }))
  check('no onsets (older analysis): no number, says to analyze again, the other three rows still shown, the lift row says n/a',
    noOnsets.status === 'no-onsets' && noOnsets.reactivity === null && /no onsets/i.test(noOnsets.headline) && noOnsets.rows.length === 4 && noOnsets.rows[0].value === 'n/a' && noOnsets.rows[1].value.endsWith('%'))
  check('no onsets: an empty onset list is the same state', buildSyncPanel(input(locked(), { analysis: analysis({ onsets: [] }) })).status === 'no-onsets')
  // every onset inside a deliberate rest: the show is dark around the only onset
  const restOnly = buildSyncPanel(input([cue('strip', 30, 100), { ...cue('strip', 30.5, 0), parameters: { state: false } }], { analysis: analysis({ onsets: [{ time: 10, strength: 50, pitchHz: 0 }, { time: 12, strength: 50, pitchHz: 0 }] }) }))
  check('onsets all inside rests: a message, no number, no throw', restOnly.status === 'no-onsets' && restOnly.reactivity === null && /rest/.test(restOnly.headline), `${restOnly.status} ${restOnly.headline}`)
  const broken = { ...input(locked()), cues: [{ id: 'x', lightId: 'strip', startTime: 1, endTime: 2, type: EffectType.Color } as unknown as Effect] }
  let threw = false
  let errorModel: ReturnType<typeof buildSyncPanel> | undefined
  try { errorModel = buildSyncPanel(broken) } catch { threw = true }
  check('error: a cue the score cannot read becomes an error state, never an exception', !threw && errorModel?.status === 'error' && errorModel.reactivity === null && !!errorModel.error, errorModel?.status)
}

// ---------- 5. the memo key ----------
{
  const cues = locked()
  const base = syncPanelKey(input(cues))
  check('key: identical input, identical key', base === syncPanelKey(input(locked())) && base === syncPanelKey(input([...cues].reverse())), 'order of the cue list is not a change')
  const moved = cues.map((c, i) => (i === 3 ? { ...c, startTime: c.startTime + 0.05, endTime: c.endTime + 0.05 } : c))
  check('key: a moved cue changes it', syncPanelKey(input(moved)) !== base)
  check('key: a changed parameter changes it', syncPanelKey(input(cues.map((c, i) => (i === 2 ? { ...c, parameters: { ...c.parameters, brightness: 55 } } : c)))) !== base)
  check('key: a removed cue changes it', syncPanelKey(input(cues.slice(1))) !== base)
  check('key: a light switched out of the show changes it', syncPanelKey(input(cues, { lights: [strip, { ...lamp, inShow: false }, cloud] })) !== base)
  check('key: a light that is only renamed does not (concept off)', syncPanelKey(input(cues, { lights: [{ ...strip, name: 'Renamed' }, lamp, cloud] })) === base && lightsSignature([strip]) === lightsSignature([{ ...strip, name: 'x' }]))
  check('key: placement, anchor, fixture and name count when the Piano keys row reads them', lightsSignature([strip], true) !== lightsSignature([{ ...strip, name: 'x' }], true)
    && lightsSignature([strip], true) !== lightsSignature([{ ...strip, position3d: { x: 9, y: 0, z: 0 } }], true)
    && lightsSignature([strip], true) !== lightsSignature([{ ...strip, position: { x: 99, y: 1 } }], true)
    && lightsSignature([strip], true) !== lightsSignature([{ ...strip, anchorId: 'wall' }], true)
    && lightsSignature([strip], true) !== lightsSignature([{ ...strip, fixtureMeshType: 'bar' }], true))
  check('key: other onsets change it', syncPanelKey(input(cues, { analysis: analysis({ onsets: onsets.slice(1) }) })) !== base && analysisSignature(analysis()) !== analysisSignature(analysis({ onsets: undefined })))
  check('key: another duration changes it', syncPanelKey(input(cues, { analysis: analysis({ duration: DURATION + 1 }) })) !== base)
  check('key: other sections change it', syncPanelKey(input(cues, { sections: [{ startTime: 0, endTime: 30, sectionType: 'verse' }] })) !== base)
  check('key: a spatial effect changes it', syncPanelKey(input(cues, { globalEffectCount: 1 })) !== base)
  check('model carries the key it was built from (the component\'s memo test)', buildSyncPanel(input(cues)).key === base && buildSyncPanel(input(cues), base).key === base)
}

// ---------- 6. wiring (source text: a Vue file cannot be bundled here) ----------
{
  const read = (file: string) => fs.readFileSync(path.resolve(process.cwd(), file), 'utf8')
  const panel = read('src/components/ShowSyncPanel.vue')
  const editor = read('src/components/TimelineEditor.vue')
  check('wiring (source text): the panel is mounted in Step 3 and imported once', (editor.match(/<ShowSyncPanel\s*\/>/g) ?? []).length === 1 && /import ShowSyncPanel from '\.\/ShowSyncPanel\.vue'/.test(editor))
  check('wiring (source text): stale comes from the store getter that drives the stale bar', /const isStale = computed\(\(\) => timelineStore\.isSettingsStale\)/.test(panel) && /data-testid="sync-stale"/.test(panel) && /'stale': ?isStale|:class="\{ stale: isStale \}"/.test(panel))
  check('wiring (source text): nothing is read or scored while the panel is closed (getter returns before touching the cues; run() returns when closed)',
    /\(\) => \(open\.value \? timelineStore\.effects : null\)/.test(panel) && /if \(!open\.value\) return;/.test(panel) && !/immediate: true/.test(panel))
  check('wiring (source text): the cue watcher is shallow (depth 1) so hand edits do not walk every cue field', /deep: 1/.test(panel) && !/deep: true/.test(panel))
  check('wiring (source text): the result is memoised on the key and recomputed after a quiet period', /model\.value\.key === key/.test(panel) && /DEBOUNCE_MS/.test(panel) && /setTimeout\(run, DEBOUNCE_MS\)/.test(panel))
  check('wiring (source text): loading, updating and error states exist', ['sync-loading', 'sync-updating', 'sync-error', 'sync-headline', 'sync-caption', 'sync-global-note'].every(t => panel.includes(`data-testid="${t}"`)))
  check('wiring (source text): no network or storage call from the panel', !/fetch\(|axios|XMLHttpRequest|localStorage|WebSocket/.test(panel) && !/fetch\(|axios|localStorage/.test(read('src/services/showSyncPanel.ts')))
}

console.log(`syncpanel checks: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
