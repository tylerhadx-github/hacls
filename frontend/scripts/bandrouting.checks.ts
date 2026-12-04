/**
 * Headless checks for per-light band routing of Pulse Lock (`src/services/pulseBandRouting.ts`, wired into
 * `src/services/pulseLock.ts`; "Per-band routing" in docs/delivery/pulse-lock.md). Run with `yarn check:bandrouting`.
 * No audio, no network, no Home Assistant, no hardware. `Math.random` is replaced by a function that throws.
 *
 * Synthetic song (`bandrouting.fixture.ts`): 4/4, bass onsets on beats 1 and 3, high onsets on every eighth note, each
 * onset carrying the analyzer's band fields. At 100 BPM the bass is every 1.2 s and the eighths every 0.3 s.
 *
 * What it proves:
 *  - routing off (the default, an absent key, 'manual' with no override, or disabled Pulse Lock) leaves the output
 *    bit-identical to the code as it was BEFORE routing: 26 frozen hashes (global band x variation x scope x beat-grid)
 *    recorded from the pre-routing build, and the report grows no routing field;
 *  - the settings (sanitizer, saved JSON, old files), the per-light override (showNormalize) and the Step 3 stale hash;
 *  - the exact auto rule, row by row (size, fixture, strip length, latency class, manual override, bad values);
 *  - with routing on: the strips' flashes land on the bass onsets and never on the off-bass eighths, the small accent
 *    light's flashes land on the eighths, each light's stream equals what that band alone gives, the pulse is extracted
 *    once per distinct band per section, the fallbacks (no pattern in a band, no band data), and the rules the pass
 *    already had (plugs and cloud lamps never pulse, In show, scope, LIFX spacing, 4 pulses per second, the shared call
 *    ceiling on the real exported script, determinism).
 */
import fs from 'node:fs'
import path from 'node:path'
import { YamlGenerator } from '../src/services/yamlGenerator'
import { countServiceCalls } from '../src/services/showCallEstimate'
import { extractPulse } from '../src/services/pulseExtractor'
import { beatGrid } from '../src/services/songStructure'
import { showLights } from '../src/services/lightsInShow'
import {
  DEFAULT_PULSE_LOCK_SETTINGS, LEGACY_PULSE_LOCK_SETTINGS, applyPulseLock, isDefaultPulseLockSettings, pulseCallCeiling, pulseLockForNewSong,
  sanitizePulseLockSettings, summarizePulseLock, type PulseLockReport, type PulseLockSettings,
} from '../src/services/pulseLock'
import {
  SHORT_STRIP_METRES, autoPulseBand, onsetsHaveBandStrengths, resolveBandRoutes, sanitizeLightPulseBand, sanitizePulseBand,
} from '../src/services/pulseBandRouting'
import type { PulseOnset } from '../src/services/pulseExtractor'
import { resolveLightPlacements } from '../src/services/houseAnchors3d'
import { normalizeShow } from '../src/services/showNormalize'
import {
  arePlanSettingsEqual, diffPlanSettings, normalizePlanSettings, planSettingsFor, sanitizeGeneratedShowSnapshot, type PlanSettingsInput,
} from '../src/services/planShow'
import { LightType, EffectType, getLatencyClass, type Effect, type ExportConfig, type Light } from '../src/types/models'
import {
  CLOUD, LAMP_SLOW, LEGACY_MATRIX, LIFX_SCONCE, PLUG, SCONCE_FAST, SONG_100, SONG_120, STRIP_B, STRIP_LONG, buildRig, fnv, hashPlan, mulberry32, pulseSettings,
} from './bandrouting.fixture'

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) passed++
  else {
    failed++
    console.error(`FAIL ${name}${detail ? `: ${detail}` : ''}`)
  }
}
const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

Math.random = () => { throw new Error('Math.random must not be used') }

const readSource = (relative: string) => fs.readFileSync(path.resolve(process.cwd(), relative), 'utf8')

// ---------------------------------------------------------------------------------------------------------------
// helpers
const flashTimes = (effects: Effect[], lightId: string): number[] =>
  [...new Set(effects.filter(e => e.lightId === lightId && e.parameters.pulseFlash).map(e => e.startTime))].sort((a, b) => a - b)
const lifxCues = (effects: Effect[], lightId: string) =>
  effects.filter(e => e.lightId === lightId && e.parameters.pulseLock && e.parameters.lifxEffect === 'pulse')
const pulseCuesOf = (effects: Effect[], lightId: string) => effects.filter(e => e.lightId === lightId && e.parameters.pulseLock)
const near = (t: number, truth: readonly number[], tol: number) => truth.some(x => Math.abs(x - t) <= tol)
const TOL = 0.03

const CONFIG: ExportConfig = { mqttTopic: 'fixture/topic', scriptName: 'Band Routing Fixture', transitionSpeed: 0.3 }
const exportedCalls = (lights: Light[], effects: Effect[], duration: number): number =>
  countServiceCalls(new YamlGenerator().generateScriptOnly(lights, effects, { ...CONFIG, groupCalls: true }, duration))

const song100 = SONG_100.buildSong()
const truthBass = song100.bass
const truthEighths = song100.eighths
const truthOffBass = truthEighths.filter(t => !truthBass.includes(t))
const plan100 = (settings: PulseLockSettings | undefined, extra: Parameters<typeof SONG_100.plan>[1] = {}) =>
  SONG_100.plan(settings, { onsets: song100.onsets, ...extra })

// ---------------------------------------------------------------------------------------------------------------
// 0. routing off is bit-identical to the pre-routing build
// FROZEN hashes: recorded from the code as it was before band routing existed (SONG_120, the legacy matrix), by
// `hashPlan` = FNV-1a of JSON.stringify({ effects, pulse }). They must never be re-recorded to make a change pass.
const FROZEN: Record<string, string> = {
  'all/v1/all': '2fc85497', 'all/v1/peaks': '35f890ce', 'all/v2/all': '91bc0810', 'all/v2/peaks': 'd854e9a7', 'all/v3/all': '39b3f755', 'all/v3/peaks': '00fffbea',
  'bass/v1/all': '52f07053', 'bass/v1/peaks': 'e10f9971', 'bass/v2/all': 'a9d0995e', 'bass/v2/peaks': '3bfbf476', 'bass/v3/all': '05e1a82b', 'bass/v3/peaks': 'b56f3676',
  'mid/v1/all': '67e79a60', 'mid/v1/peaks': '392d4f22', 'mid/v2/all': 'b9a68b33', 'mid/v2/peaks': '23b71fb5', 'mid/v3/all': '1899c05a', 'mid/v3/peaks': 'd249016c',
  'high/v1/all': 'a9b45521', 'high/v1/peaks': '26b09f69', 'high/v2/all': '659c741b', 'high/v2/peaks': '9877d13e', 'high/v3/all': 'da18001c', 'high/v3/peaks': '3764705d',
  'all/v1/all/beatgrid': '2fc85497', 'bass/v2/all/beatgrid': 'a9d0995e',
}
{
  const onsets120 = SONG_120.buildSong().onsets
  check('frozen table covers the whole legacy matrix (26 cases)', LEGACY_MATRIX.length === 26 && LEGACY_MATRIX.every(m => FROZEN[m.key] !== undefined))
  let absent = 0
  let explicitOff = 0
  let manualNone = 0
  const wrong: string[] = []
  for (const m of LEGACY_MATRIX) {
    const base = { band: m.band, scope: m.scope, allowBeatGrid: m.allowBeatGrid }
    const run = (extra: Record<string, unknown>) => hashPlan(SONG_120.plan(pulseSettings({ ...base, ...extra }), { variation: m.variation, onsets: onsets120 }))
    const h0 = run({})
    if (h0 === FROZEN[m.key]) absent++
    else wrong.push(`${m.key}: ${h0} != ${FROZEN[m.key]}`)
    if (run({ bandRouting: 'off' }) === FROZEN[m.key]) explicitOff++
    if (run({ bandRouting: 'manual' }) === FROZEN[m.key]) manualNone++
  }
  check('off (key absent): output and report match the 26 frozen pre-routing hashes', absent === 26, wrong.join('; '))
  check("off (explicit 'off'): the same 26 hashes", explicitOff === 26, String(explicitOff))
  check("manual with no light override routes nothing: the same 26 hashes", manualNone === 26, String(manualNone))

  const offRun = SONG_120.plan(pulseSettings({ bandRouting: 'off' }), { onsets: onsets120 })
  const pulse = offRun.pulse as PulseLockReport
  check('off: the report has no routing field at all', !('bandRoutes' in pulse) && !('bandExtractions' in pulse) && !('bandFallbacks' in pulse))
  const disabledAuto = SONG_120.plan(pulseSettings({ enabled: false, bandRouting: 'auto' }), { onsets: onsets120 })
  const disabledPlain = SONG_120.plan(undefined, { onsets: onsets120 })
  check('Pulse Lock disabled: auto routing changes nothing and reports nothing', eq(disabledAuto.effects, disabledPlain.effects) && disabledAuto.pulse === null)
  check('disabled show hash is frozen too (no pulse cue anywhere)', fnv(JSON.stringify(disabledPlain.effects)) === '94258145' && !disabledPlain.effects.some(e => e.parameters.pulseLock))
}

// ---------------------------------------------------------------------------------------------------------------
// 1. the setting: sanitizer and saved JSON
{
  check('default settings have no bandRouting key and are default', !('bandRouting' in DEFAULT_PULSE_LOCK_SETTINGS) && isDefaultPulseLockSettings(DEFAULT_PULSE_LOCK_SETTINGS))
  const keep = (v: unknown) => sanitizePulseLockSettings({ enabled: true, bandRouting: v }).bandRouting
  check("sanitizer keeps 'auto' and 'manual'", keep('auto') === 'auto' && keep('manual') === 'manual')
  check("sanitizer drops 'off', junk and wrong types (the key is omitted, so the saved JSON is what it was)",
    ['off', 'AUTO', 'bass', '', 7, null, true, {}, [], 'sideways'].every(v => !('bandRouting' in sanitizePulseLockSettings({ enabled: true, bandRouting: v }))))
  check("a settings object saved before routing (no key) sanitizes to the same object it was", eq(sanitizePulseLockSettings({ enabled: true, scope: 'peaks', band: 'bass' }), { ...DEFAULT_PULSE_LOCK_SETTINGS, enabled: true, band: 'bass' }))
  const auto = sanitizePulseLockSettings({ enabled: true, bandRouting: 'auto' })
  check('round trip through JSON is stable', eq(sanitizePulseLockSettings(JSON.parse(JSON.stringify(auto))), auto) && auto.bandRouting === 'auto')
  check("a non-default routing is not 'default settings'", !isDefaultPulseLockSettings(sanitizePulseLockSettings({ bandRouting: 'auto' })))
  check('sanitizePulseBand: the four bands only', ['all', 'bass', 'mid', 'high'].every(b => sanitizePulseBand(b) === b) && [undefined, null, 'treble', 'BASS', 3, '', {}].every(v => sanitizePulseBand(v) === undefined))
}

// ---------------------------------------------------------------------------------------------------------------
// 2. the auto rule, row by row
{
  const base = (over: Partial<Light>): Light => ({ id: 'x', name: 'x', type: LightType.GoveeStrip, entityId: 'light.h6176_x', position: { x: 0, y: 0 }, ...over })
  const strip = (len: number | undefined, over: Partial<Light> = {}) => base({
    position3d: { x: 0, y: 3, z: 0 }, fixtureMeshType: 'strip',
    stripPoints3d: len === undefined ? undefined : [{ x: 0, y: 3, z: 0 }, { x: len, y: 3, z: 0 }], ...over,
  })
  const bandOf = (light: Light, all: Light[] = [light]) => autoPulseBand(light, resolveLightPlacements(all).find(p => p.lightId === light.id))
  check('rule 1: a 6 m strip follows the bass', bandOf(strip(6)) === 'bass')
  check(`rule 1: a strip exactly ${SHORT_STRIP_METRES} m long follows the bass (the limit is "under")`, bandOf(strip(SHORT_STRIP_METRES)) === 'bass')
  check('rule 1: a 0.5 m strip is a medium light (mid)', bandOf(strip(0.5)) === 'mid')
  check('rule 1: a strip with no length set is drawn 3 m long: bass', bandOf(strip(undefined)) === 'bass')
  check('rule 1: a white strip is a strip: bass', bandOf(strip(6, { type: LightType.GoveeStripWhite })) === 'bass')
  check('rule 1: a Govee strip hidden from the 3D scene is judged by its type: bass', bandOf(base({ anchorId: 'none' })) === 'bass')
  const bulb = (mesh: Light['fixtureMeshType'], over: Partial<Light> = {}) => base({
    type: LightType.GoveeBulb, transportType: 'local_lan', entityId: 'light.h6008_x', position3d: { x: 1, y: 1, z: 1 }, fixtureMeshType: mesh, ...over,
  })
  check('rule 2: a tree follows the bass', bandOf(bulb('tree')) === 'bass')
  check('rule 2: a bush follows the bass', bandOf(bulb('bush')) === 'bass')
  check('rule 3: a sconce on a fast light follows the highs', bandOf(bulb('sconce')) === 'high')
  check('rule 3: a window on a fast light follows the highs', bandOf(bulb('window')) === 'high')
  for (const mesh of ['lamp_post', 'flood', 'deer', 'snowman'] as const) check(`rule 4: a ${mesh} follows the mids`, bandOf(bulb(mesh)) === 'mid')
  check('rule 4: a bulb hidden from the 3D scene (no fixture) follows the mids', bandOf(bulb(undefined, { anchorId: 'none' })) === 'mid')
  const lifx = (mesh: Light['fixtureMeshType']) => base({ type: LightType.LifxBulb, entityId: 'light.lifx_x', position3d: { x: 1, y: 1, z: 1 }, fixtureMeshType: mesh })
  check('rule 5: a slow (LIFX) lamp is never auto-routed to the highs: a sconce gives mid', getLatencyClass(lifx('sconce')) === 'slow' && bandOf(lifx('sconce')) === 'mid')
  check('rule 5: a slow lamp on a window gives mid too', bandOf(lifx('window')) === 'mid')
  check('rule 5 does not touch the other rows: a slow lamp on a tree is still bass', bandOf(lifx('tree')) === 'bass')
  check('rule 3 vs 5: the same sconce on a FAST light stays high', bandOf(bulb('sconce')) === 'high')

  // resolveBandRoutes
  const rig = buildRig()
  const participants = rig.filter(l => [STRIP_LONG, STRIP_B, SCONCE_FAST, LAMP_SLOW, LIFX_SCONCE].includes(l.id))
  const routesAuto = resolveBandRoutes(participants, 'auto', rig)!
  check('fixture rig, auto: strips bass, accent sconce high, lamp post mid, LIFX sconce mid',
    routesAuto.get(STRIP_LONG)?.band === 'bass' && routesAuto.get(STRIP_B)?.band === 'bass' && routesAuto.get(SCONCE_FAST)?.band === 'high'
    && routesAuto.get(LAMP_SLOW)?.band === 'mid' && routesAuto.get(LIFX_SCONCE)?.band === 'mid' && [...routesAuto.values()].every(r => r.source === 'auto'))
  check("off, undefined and an unknown mode route nothing", resolveBandRoutes(participants, 'off', rig) === null && resolveBandRoutes(participants, undefined, rig) === null
    && resolveBandRoutes(participants, 'bogus' as never, rig) === null)
  check('manual with no override routes nothing', resolveBandRoutes(participants, 'manual', rig) === null)
  const withOverride = participants.map(l => (l.id === STRIP_B ? { ...l, pulseBand: 'high' as const } : l))
  const manual = resolveBandRoutes(withOverride, 'manual', rig)!
  check('manual: only the light with a band is routed, and as manual', manual.size === 1 && manual.get(STRIP_B)?.band === 'high' && manual.get(STRIP_B)?.source === 'manual')
  const autoOver = resolveBandRoutes(withOverride, 'auto', rig)!
  check("auto: a light's own band wins over the automatic one, the rest stay automatic",
    autoOver.get(STRIP_B)?.band === 'high' && autoOver.get(STRIP_B)?.source === 'manual' && autoOver.get(STRIP_LONG)?.band === 'bass' && autoOver.get(STRIP_LONG)?.source === 'auto')
  const badOver = participants.map(l => (l.id === STRIP_B ? ({ ...l, pulseBand: 'treble' } as unknown as Light) : l))
  check('an invalid pulseBand on a light is ignored (the automatic band applies)', resolveBandRoutes(badOver, 'auto', rig)!.get(STRIP_B)?.band === 'bass')
  check("an explicit 'all' override is honoured", resolveBandRoutes(participants.map(l => (l.id === STRIP_B ? { ...l, pulseBand: 'all' as const } : l)), 'auto', rig)!.get(STRIP_B)?.band === 'all')
  check('sanitizeLightPulseBand: a copy, valid kept, invalid dropped, no key added', (() => {
    const a = sanitizeLightPulseBand({ id: 'a' } as Partial<Light>)
    const b = sanitizeLightPulseBand({ id: 'b', pulseBand: 'bass' } as Partial<Light>)
    const c = sanitizeLightPulseBand({ id: 'c', pulseBand: 'x' } as unknown as Partial<Light>)
    return !('pulseBand' in a) && b.pulseBand === 'bass' && !('pulseBand' in c)
  })())
}

// ---------------------------------------------------------------------------------------------------------------
// 3. routing on: each light follows its own band
const autoSettings = pulseSettings({ bandRouting: 'auto' })
const routed = plan100(autoSettings)
const routedReport = routed.pulse as PulseLockReport
const routedEffects = routed.effects
const flashesStrip = flashTimes(routedEffects, STRIP_LONG)
const flashesStripB = flashTimes(routedEffects, STRIP_B)
const flashesSconce = flashTimes(routedEffects, SCONCE_FAST)
{
  check('auto: pulses were written and nothing was blocked', routedReport.enabled && routedReport.blocked === '' && routedReport.pulsesKept > 0, routedReport.blocked)
  check('auto: the report lists the five routed lights with their bands',
    routedReport.bandRoutes?.length === 5
    && routedReport.bandRoutes.find(r => r.lightId === STRIP_LONG)?.band === 'bass'
    && routedReport.bandRoutes.find(r => r.lightId === SCONCE_FAST)?.band === 'high'
    && routedReport.bandRoutes.find(r => r.lightId === LAMP_SLOW)?.band === 'mid')

  // strips: the bass
  check('strip has many flashes (>= 20)', flashesStrip.length >= 20, String(flashesStrip.length))
  const stripOnBass = flashesStrip.filter(t => near(t, truthBass, TOL)).length
  check("strip: every flash is on a bass onset (beats 1 and 3)", stripOnBass === flashesStrip.length, `${stripOnBass}/${flashesStrip.length}`)
  check('strip: not one flash on an off-bass eighth note (the high onsets)', !flashesStrip.some(t => near(t, truthOffBass, TOL)))
  // two stretches of loud music with no choreography cue in the way (the planner's own dark rests and opening white flashes leave gaps elsewhere)
  const covered = [[17.5, 30], [39.5, 49]].map(([from, to]) => {
    const onsets = truthBass.filter(t => t >= from && t <= to)
    return { total: onsets.length, hit: onsets.filter(t => near(t, flashesStrip, TOL)).length }
  })
  check('strip: the flashes cover the bass onsets of the loud stretches (every one of them)', covered.every(c => c.total >= 8 && c.hit === c.total), JSON.stringify(covered))
  check('both strips follow the same bass stream: every flash of Strip B is a flash of the roof strip (which also has the opening one)',
    flashesStripB.length > 20 && flashesStripB.every(t => flashesStrip.includes(t)) && flashesStrip.length - flashesStripB.length <= 2, `${flashesStrip.length} vs ${flashesStripB.length}`)

  // small accent light: the highs
  check('accent sconce flashes more often than the strips (it follows the eighths)', flashesSconce.length > flashesStrip.length * 2, `${flashesSconce.length} vs ${flashesStrip.length}`)
  check('accent sconce: every flash is on an eighth note', flashesSconce.every(t => near(t, truthEighths, TOL)))
  const offBassFlashes = flashesSconce.filter(t => near(t, truthOffBass, TOL)).length
  check('accent sconce: most of its flashes are on off-bass eighths (it is not following the bass)', offBassFlashes / flashesSconce.length > 0.5, `${offBassFlashes}/${flashesSconce.length}`)
  check('accent sconce: flashes come 0.3 s apart in a loud section (the eighth-note grid)', (() => {
    const loud = flashesSconce.filter(t => t > 18 && t < 30)
    const gaps = loud.slice(1).map((t, i) => t - loud[i])
    return gaps.length > 20 && gaps.every(g => Math.abs(g - 0.3) < 0.03)
  })())

  // cross-check against the extractor: a light's stream is exactly what that band alone would give
  const globalBass = plan100(pulseSettings({ band: 'bass' }))
  const globalHigh = plan100(pulseSettings({ band: 'high' }))
  check('no budget step was taken in these runs (so the cross-checks compare full streams)', routedReport.budgetSteps.length === 0 && (globalBass.pulse as PulseLockReport).budgetSteps.length === 0 && (globalHigh.pulse as PulseLockReport).budgetSteps.length === 0)
  check("strip's flashes equal the flashes the same strip gets when the whole show follows the bass", eq(flashesStrip, flashTimes(globalBass.effects, STRIP_LONG)))
  check("accent sconce's flashes equal the flashes it gets when the whole show follows the highs", eq(flashesSconce, flashTimes(globalHigh.effects, SCONCE_FAST)))
  check('routing is not the same show as no routing', hashPlan(routed) !== hashPlan(plan100(pulseSettings({}))) && !eq(flashesStrip, flashTimes(plan100(pulseSettings({})).effects, STRIP_LONG)))

  // the extractor really finds these in each section (the evidence the routing uses)
  const grid = beatGrid(SONG_100.timeline, SONG_100.bpm, 64)
  const bassRes = SONG_100.sections.map(s => extractPulse(song100.onsets, s, grid, { bpm: 100, band: 'bass' }))
  check('extractor, bass band: a locked pattern in every section with a 1.2 s pulse', bassRes.every(r => r.source === 'ostinato' && Math.abs(r.times[1] - r.times[0] - 1.2) < 0.03))
  const highRes = SONG_100.sections.map(s => extractPulse(song100.onsets, s, grid, { bpm: 100, band: 'high' }))
  check('extractor, high band: a locked pattern in every section with a 0.3 s pulse', highRes.every(r => r.source === 'ostinato' && Math.abs(r.times[1] - r.times[0] - 0.3) < 0.03))
  const midRes = SONG_100.sections.map(s => extractPulse(song100.onsets, s, grid, { bpm: 100, band: 'mid' }))
  check('extractor, mid band: no locked pattern anywhere (the song has no mid onsets)', midRes.every(r => r.source !== 'ostinato'))
}

// ---------------------------------------------------------------------------------------------------------------
// 4. one extraction per distinct band per section (cache)
{
  const inScope = routedReport.sections.filter(s => s.status !== 'not_in_scope').length
  const ex = routedReport.bandExtractions ?? {}
  check('extractions: bass, mid, high and all once per section in scope, and nothing else',
    inScope === SONG_100.sections.length && ex.bass === inScope && ex.mid === inScope && ex.high === inScope && ex.all === inScope && Object.keys(ex).length === 4, JSON.stringify(ex))
  check('extractions: 4 bands x sections, not one per light (5 lights)', Object.values(ex).reduce((a, b) => a + (b ?? 0), 0) === 4 * inScope)
  const peaks = plan100(pulseSettings({ bandRouting: 'auto', scope: 'peaks' })).pulse as PulseLockReport
  const exPeaks = peaks.bandExtractions ?? {}
  const peakScope = peaks.sections.filter(s => s.status !== 'not_in_scope').length
  check('extractions: sections outside the scope are never extracted', peakScope < inScope && exPeaks.bass === peakScope && exPeaks.high === peakScope && exPeaks.all === peakScope, JSON.stringify(exPeaks))
  const onlyStrips = buildRig().filter(l => l.id === STRIP_LONG || l.id === STRIP_B || l.id === PLUG)
  const exStrips = (plan100(autoSettings, { lights: onlyStrips }).pulse as PulseLockReport).bandExtractions ?? {}
  check('extractions: two bass lights extract the bass once per section; the bands nobody needs are never extracted', exStrips.bass === inScope && exStrips.high === undefined && exStrips.mid === undefined && exStrips.all === undefined, JSON.stringify(exStrips))
}

// ---------------------------------------------------------------------------------------------------------------
// 5. fallbacks
{
  // mid has no pattern: the two mid lights follow 'all'
  check("fallback: the mid lights' band has no pattern, so each section counts them as fallbacks", (routedReport.bandFallbacks ?? 0) === 2 * routedReport.sections.filter(s => s.status === 'pulsed').length, String(routedReport.bandFallbacks))
  const allRun = plan100(pulseSettings({ band: 'all' }))
  const lampFallback = lifxCues(routedEffects, LAMP_SLOW)
  const lampAll = lifxCues(allRun.effects, LAMP_SLOW)
  check("fallback: a mid light follows the 'all' pulse (same firmware pulse cues as when the whole show follows all notes)", lampFallback.length > 0 && eq(lampFallback.map(e => [e.startTime, e.endTime, e.parameters.lifxPeriod, e.parameters.lifxCycles]), lampAll.map(e => [e.startTime, e.endTime, e.parameters.lifxPeriod, e.parameters.lifxCycles])))
  check('both mid lights (lamp post and the LIFX sconce demoted from high) get identical pulse cues', eq(lifxCues(routedEffects, LAMP_SLOW).map(e => [e.startTime, e.endTime, e.parameters.lifxCycles]), lifxCues(routedEffects, LIFX_SCONCE).map(e => [e.startTime, e.endTime, e.parameters.lifxCycles])))
  const summary = summarizePulseLock(routedReport).join(' | ')
  check('the summary says which bands the lights follow and that some followed another pulse (generic wording, not "all notes")',
    /Band routing: bass: Roof strip, Strip B; mid: Lamp post, LIFX sconce; high: Accent sconce/.test(summary) && /followed another pulse instead/.test(summary) && !/followed all notes instead/.test(summary), summary.slice(0, 400))

  // no high onsets in the song: the accent light falls back to 'all' (here: only the bass onsets exist)
  const noHigh = SONG_100.buildSong({ withHigh: false })
  const noHighRun = plan100(autoSettings, { onsets: noHigh.onsets })
  const noHighSconce = flashTimes(noHighRun.effects, SCONCE_FAST)
  check('fallback: no high onsets in the song: the accent light still pulses (on the all-notes pulse, which is the bass here)', noHighSconce.length > 20 && noHighSconce.every(t => near(t, truthBass, TOL)))
  check('fallback: ...and the report counts it', (noHighRun.pulse?.bandFallbacks ?? 0) >= SONG_100.sections.length)

  // an analysis without band fields: routing is bypassed, so the show equals the one with routing off (every variation)
  const noBands = SONG_100.buildSong({ withBands: false }).onsets
  const noBandsRouted = plan100(autoSettings, { onsets: noBands })
  const noBandsOff = plan100(pulseSettings({}), { onsets: noBands })
  check('no band fields in the analysis: routing gives exactly the same cues as no routing (variation 1)', eq(noBandsRouted.effects, noBandsOff.effects))
  check('no band fields: every light pulses on the same times', eq(flashTimes(noBandsRouted.effects, STRIP_LONG), flashTimes(noBandsRouted.effects, SCONCE_FAST)) && flashTimes(noBandsRouted.effects, STRIP_LONG).length > 20)
  for (const variation of [2, 3]) {
    for (const mode of ['auto', 'manual'] as const) {
      const lights = mode === 'manual' ? buildRig().map(l => (l.id === STRIP_B ? { ...l, pulseBand: 'high' as const } : l)) : buildRig()
      const r = plan100(pulseSettings({ bandRouting: mode }), { onsets: noBands, variation, lights })
      const o = plan100(pulseSettings({}), { onsets: noBands, variation, lights })
      check(`no band fields, variation ${variation}, ${mode}: identical to off (no turn-taking split by band), same report except the note`,
        eq(r.effects, o.effects) && eq({ ...r.pulse, bandRoutingSkipped: undefined }, { ...o.pulse, bandRoutingSkipped: undefined }) && flashTimes(r.effects, STRIP_LONG).length > 10)
    }
  }
  const skipped = noBandsRouted.pulse as PulseLockReport
  check('no band fields: the report says routing was not applied and lists no routes', !!skipped.bandRoutingSkipped && !('bandRoutes' in skipped) && !('bandFallbacks' in skipped) && !('bandExtractions' in skipped))
  check('no band fields: the summary says so', summarizePulseLock(skipped).some(l => /Band routing was not applied: this analysis has no per-band onsets/.test(l)))
  check('routing off with no band fields: no "not applied" note', !('bandRoutingSkipped' in (noBandsOff.pulse as PulseLockReport)))
  check('onsetsHaveBandStrengths: needs all three finite on at least one onset',
    !onsetsHaveBandStrengths(noBands) && !onsetsHaveBandStrengths(undefined) && !onsetsHaveBandStrengths([])
    && !onsetsHaveBandStrengths([{ bassStrength: 1, midStrength: 2 }]) && !onsetsHaveBandStrengths([{ bassStrength: 1, midStrength: 2, highStrength: Number.NaN }])
    && onsetsHaveBandStrengths([{}, { bassStrength: 0, midStrength: 0, highStrength: 0 }]) && onsetsHaveBandStrengths(song100.onsets))
  const someBands = [...noBands.slice(0, 40), ...song100.onsets.slice(40)]
  check('a mixed analysis (some onsets with band fields) still routes', !!plan100(autoSettings, { onsets: someBands }).pulse?.bandRoutes)

  // a beat-grid fallback only when allowed: a locked pattern in the chain beats a beat-grid in the light's own band
  const quiet = plan100(pulseSettings({ bandRouting: 'auto', allowBeatGrid: true }))
  const mid = (quiet.pulse as PulseLockReport)
  check("beat-grid allowed: the mid lights (no pattern in their band) still follow the locked all-notes pattern, not the beat grid", eq(lifxCues(quiet.effects, LAMP_SLOW).map(e => e.startTime), lampFallback.map(e => e.startTime)) && mid.sections.every(s => s.source === 'ostinato'))
}

// ---------------------------------------------------------------------------------------------------------------
// 6. manual override and modes
{
  const rigOverride = buildRig().map(l => (l.id === STRIP_B ? { ...l, pulseBand: 'high' as const } : l))
  const o = plan100(autoSettings, { lights: rigOverride })
  check("override: Strip B set to high follows the highs, like the accent light's stream", (() => {
    const f = flashTimes(o.effects, STRIP_B)
    return f.length > flashesStrip.length * 2 && f.every(t => near(t, truthEighths, TOL))
  })())
  check('override: the other strip still follows the bass', eq(flashTimes(o.effects, STRIP_LONG), flashesStrip))
  check('override: the report marks the light as manual', o.pulse?.bandRoutes?.find(r => r.lightId === STRIP_B)?.source === 'manual' && o.pulse?.bandRoutes?.find(r => r.lightId === STRIP_LONG)?.source === 'auto')

  const m = plan100(pulseSettings({ bandRouting: 'manual' }), { lights: rigOverride })
  const globalAll = plan100(pulseSettings({}))
  check('manual: one light routed, listed in the report', m.pulse?.bandRoutes?.length === 1 && m.pulse.bandRoutes[0].lightId === STRIP_B)
  check("manual: Strip B follows its band (high); the other strip follows the global band (all notes)", eq(flashTimes(m.effects, STRIP_B), flashTimes(o.effects, STRIP_B)) && eq(flashTimes(m.effects, STRIP_LONG), flashTimes(globalAll.effects, STRIP_LONG)))

  const manualGlobalBass = plan100(pulseSettings({ bandRouting: 'manual', band: 'bass' }), { lights: rigOverride })
  check("manual: lights without a band follow the global band ('Follow': bass here)", eq(flashTimes(manualGlobalBass.effects, STRIP_LONG), flashesStrip))

  const allOverride = buildRig().map(l => (l.id === STRIP_LONG ? { ...l, pulseBand: 'all' as const } : l))
  const a = plan100(autoSettings, { lights: allOverride })
  check("override 'all': the strip follows every onset (the all-notes pulse)", eq(flashTimes(a.effects, STRIP_LONG), flashTimes(globalAll.effects, STRIP_LONG)))

  const junk = buildRig().map(l => (l.id === STRIP_B ? ({ ...l, pulseBand: 'treble' } as unknown as Light) : l))
  check('a junk pulseBand on a light changes nothing', eq(plan100(autoSettings, { lights: junk }).effects, routedEffects))
}

// ---------------------------------------------------------------------------------------------------------------
// 7. variations 2 and 3: alternate / chase take turns only among lights on the same stream
{
  const v2 = plan100(autoSettings, { variation: 2 })
  const f1 = flashTimes(v2.effects, STRIP_LONG)
  const f2 = flashTimes(v2.effects, STRIP_B)
  check('variation 2: the two bass strips alternate (disjoint flashes, both on bass onsets)', f1.length > 8 && f2.length > 8 && !f1.some(t => f2.includes(t)) && [...f1, ...f2].every(t => near(t, truthBass, TOL)))
  check('variation 2: the lone accent light is not paired with the strips: it flashes every high pulse', flashTimes(v2.effects, SCONCE_FAST).length > f1.length + f2.length)
  const v3 = plan100(autoSettings, { variation: 3 })
  const g1 = flashTimes(v3.effects, STRIP_LONG)
  const g2 = flashTimes(v3.effects, STRIP_B)
  check('variation 3: the two bass strips chase (disjoint flashes, both on bass onsets)', g1.length > 8 && g2.length > 8 && !g1.some(t => g2.includes(t)) && [...g1, ...g2].every(t => near(t, truthBass, TOL)))
  const v1Accent = flashTimes(plan100(autoSettings, { variation: 1 }).effects, SCONCE_FAST)
  check('variations 2 and 3: the lone accent light flashes every pulse of its own stream, exactly as in variation 1 (it has nobody to take turns with)',
    v1Accent.length > 20 && eq(flashTimes(v2.effects, SCONCE_FAST), v1Accent) && eq(flashTimes(v3.effects, SCONCE_FAST), v1Accent))
}

// ---------------------------------------------------------------------------------------------------------------
// 8. everything the pass already enforced still holds with routing on
{
  const rig = buildRig()
  const off = plan100(pulseSettings({}))
  check('plug and cloud lamp never pulse', pulseCuesOf(routedEffects, PLUG).length === 0 && pulseCuesOf(routedEffects, CLOUD).length === 0)
  check('plug and cloud lamp cues are exactly the cues they get without routing', eq(routedEffects.filter(e => e.lightId === PLUG || e.lightId === CLOUD), off.effects.filter(e => e.lightId === PLUG || e.lightId === CLOUD)))
  check('routing lists only eligible lights', routedReport.bandRoutes!.every(r => r.lightId !== PLUG && r.lightId !== CLOUD))
  const plugOverride = rig.map(l => (l.id === PLUG || l.id === CLOUD ? { ...l, pulseBand: 'high' as const } : l))
  const overridden = plan100(autoSettings, { lights: plugOverride })
  check('a band set on a plug or a cloud lamp does not make it pulse', pulseCuesOf(overridden.effects, PLUG).length === 0 && pulseCuesOf(overridden.effects, CLOUD).length === 0 && overridden.pulse!.bandRoutes!.every(r => r.lightId !== PLUG && r.lightId !== CLOUD))

  // In show
  const hidden = rig.map(l => (l.id === STRIP_B ? { ...l, inShow: false } : l))
  const h = plan100(autoSettings, { lights: hidden })
  check('In show: a light switched out has no cue at all and is not routed', !h.effects.some(e => e.lightId === STRIP_B) && !h.pulse!.bandRoutes!.some(r => r.lightId === STRIP_B) && h.pulse!.bandRoutes!.length === 4)
  check('In show: the strip still left follows the bass', flashTimes(h.effects, STRIP_LONG).every(t => near(t, truthBass, TOL)) && flashTimes(h.effects, STRIP_LONG).length > 20)

  // scope
  const peaks = plan100(pulseSettings({ bandRouting: 'auto', scope: 'peaks' }))
  const peakRows = (peaks.pulse as PulseLockReport).sections.filter(s => s.status === 'pulsed')
  const inPeak = (t: number) => peakRows.some(s => t >= s.startTime - 1e-6 && t < s.endTime + 1e-6)
  const allPeakFlashes = [STRIP_LONG, SCONCE_FAST].flatMap(id => flashTimes(peaks.effects, id))
  check('scope: with Peaks only, no flash outside the peak sections and fewer sections pulse than with All', allPeakFlashes.length > 0 && allPeakFlashes.every(inPeak) && peakRows.length < routedReport.sections.filter(s => s.status === 'pulsed').length)

  // LIFX: >= 1.5 s between pulses, firmware pulse, no discrete flash on a slow lamp
  const gapsOk = (times: number[]) => times.slice(1).every((t, i) => t - times[i] >= 1.5 - 1e-6)
  for (const id of [LAMP_SLOW, LIFX_SCONCE]) {
    const cues = lifxCues(routedEffects, id)
    check(`LIFX ${id}: firmware pulse cues, >= 1.5 s between their starts, no discrete per-note flash`, cues.length > 0 && gapsOk(cues.map(e => e.startTime)) && flashTimes(routedEffects, id).length === 0 && getLatencyClass(rig.find(l => l.id === id)!) === 'slow')
  }
  const noPulseEffect = buildRig().map(l => (l.id === LAMP_SLOW || l.id === LIFX_SCONCE ? { ...l, supportedEffects: ['colorloop'] } : l))
  const slow = plan100(autoSettings, { lights: noPulseEffect })
  const slowFlashes = flashTimes(slow.effects, LAMP_SLOW)
  check('slow lamp without effect_pulse: discrete flashes at least 1.5 s apart (the mid light follows the all-notes pulse, thinned)', slowFlashes.length > 5 && gapsOk(slowFlashes), `${slowFlashes.length} flashes`)

  // rate: at most 4 flashes in any second per light, 0.15 s apart
  let rateOk = true
  for (const id of [STRIP_LONG, STRIP_B, SCONCE_FAST, LAMP_SLOW, LIFX_SCONCE]) {
    for (const effects of [routedEffects, slow.effects]) {
      const times = flashTimes(effects, id)
      for (let i = 0; i < times.length; i++) {
        if (i > 0 && times[i] - times[i - 1] < 0.15 - 1e-6) rateOk = false
        if (times.filter(t => t >= times[i] && t < times[i] + 1).length > 4) rateOk = false
      }
    }
  }
  check('at most 4 pulses per second per light and 0.15 s apart', rateOk)

  // no light is double-driven
  const overlaps = (effects: Effect[]) => {
    let n = 0
    const byLight = new Map<string, Effect[]>()
    for (const e of effects) if (e.type === EffectType.Color) byLight.set(e.lightId, [...(byLight.get(e.lightId) ?? []), e])
    for (const list of byLight.values()) {
      list.sort((x, y) => x.startTime - y.startTime)
      for (let i = 1; i < list.length; i++) if (list[i].startTime < list[i - 1].endTime - 1e-6) n++
    }
    return n
  }
  const base = plan100(undefined).effects
  check('no light is double-driven (no overlapping colour cues added), for variations 1, 2 and 3', [1, 2, 3].every(v => overlaps(plan100(autoSettings, { variation: v }).effects) <= overlaps(plan100(undefined, { variation: v }).effects)), `${overlaps(routedEffects)} vs ${overlaps(base)}`)
  check('the show without pulses is not mutated', eq(base, plan100(undefined).effects))
  check('pulses stay in the choreography colours of the light (only plain colour cues were rewritten)', (() => {
    const colours = new Map<string, Set<string>>()
    for (const e of base) if (e.parameters.color) colours.set(e.lightId, (colours.get(e.lightId) ?? new Set()).add(JSON.stringify(e.parameters.color)))
    return routedEffects.filter(e => e.parameters.pulseLock && e.parameters.color).every(e => colours.get(e.lightId)?.has(JSON.stringify(e.parameters.color)))
  })())

  // determinism
  check('deterministic: the same input gives the same cues and report twice', hashPlan(plan100(autoSettings)) === hashPlan(plan100(autoSettings)) && hashPlan(routed) === hashPlan(plan100(autoSettings)))
}

// ---------------------------------------------------------------------------------------------------------------
// 9. the shared call ceiling still holds
{
  const rig = buildRig()
  const inShow = showLights(rig)
  const ceiling = pulseCallCeiling(64, 'sparse', false)
  for (const variation of [1, 2, 3]) {
    for (const scope of ['all', 'peaks'] as const) {
      const r = plan100(pulseSettings({ bandRouting: 'auto', scope }), { variation })
      const rep = r.pulse as PulseLockReport
      const real = exportedCalls(inShow, r.effects, 64)
      check(`ceiling v${variation}/${scope}: the exported grouped script is within ${ceiling} and equals the report`, real <= ceiling && real === rep.callsGrouped && rep.ceiling === ceiling, `${real} vs ${ceiling}, report ${rep.callsGrouped}`)
    }
  }
  const unrouted = plan100(pulseSettings({})).pulse as PulseLockReport
  check('routing costs calls (separate streams cannot group) but stays under the ceiling', routedReport.callsGrouped >= unrouted.callsGrouped && routedReport.callsGrouped <= ceiling, `${routedReport.callsGrouped} vs ${unrouted.callsGrouped}`)

  // force the ladder: a counter three times the real count, so the real script is far over the ceiling
  const baseEffects = plan100(undefined).effects
  let n = 0
  const run = (settings: PulseLockSettings, counter: (effects: Effect[]) => number) =>
    applyPulseLock({
      effects: baseEffects, lights: inShow, sections: SONG_100.sections, timeline: SONG_100.timeline, onsets: song100.onsets, bpm: 100, duration: 64,
      density: 'sparse', settings, variation: 1, newId: () => `ladder_${++n}`, countCalls: counter,
    })
  const triple = (effects: Effect[]) => 3 * exportedCalls(inShow, effects, 64)
  const free = run(autoSettings, effects => exportedCalls(inShow, effects, 64))
  const squeezed = run(autoSettings, triple)
  check('ladder: with a counter that forces the ceiling the ladder takes a step and the counted calls fit', squeezed.report.budgetSteps.length > 0 && triple(squeezed.effects) <= ceiling && squeezed.report.callsGrouped <= ceiling, JSON.stringify(squeezed.report.budgetSteps))
  check('ladder: fewer pulses are kept than without the squeeze, and what is kept is still routed (strip on bass, accent on eighths)',
    squeezed.report.pulsesKept > 0 && squeezed.report.pulsesKept < free.report.pulsesKept
    && flashTimes(squeezed.effects, STRIP_LONG).every(t => near(t, truthBass, TOL)) && flashTimes(squeezed.effects, SCONCE_FAST).every(t => near(t, truthEighths, TOL)),
    `${squeezed.report.pulsesKept} vs ${free.report.pulsesKept}`)
  // `every` on an empty list is true, so say that each routed light really still flashes, and fewer times than when free
  const perLight = [STRIP_LONG, STRIP_B, SCONCE_FAST].map(id => ({ id, kept: flashTimes(squeezed.effects, id).length, free: flashTimes(free.effects, id).length }))
  check('ladder: every routed fast light (both strips and the accent light) still flashes after the squeeze, and less often than when free',
    perLight.every(p => p.kept > 0 && p.kept < p.free), JSON.stringify(perLight))
  const same = run(autoSettings, effects => exportedCalls(inShow, effects, 64))
  const withoutIds = (effects: Effect[]) => effects.map(({ id: _id, ...rest }) => rest)
  check('ladder: unconstrained, the direct call gives the same cues as the planner did (ids aside)', eq(withoutIds(same.effects), withoutIds(routedEffects)))
  const impossible = run(autoSettings, effects => 3 * exportedCalls(inShow, effects, 64) + 100000)
  check('ladder: when even the base show is over the ceiling no pulse is added', impossible.report.baseOverBudget && impossible.effects === baseEffects && impossible.report.pulsesKept === 0)
}

// ---------------------------------------------------------------------------------------------------------------
// 10. saved shows: the per-light override and the settings survive load and save, junk does not
{
  const raw = (lights: unknown[], pulseLock?: unknown) => ({
    id: 'band_check', name: 'Band check', updatedAt: '2026-12-04T00:00:00.000Z', duration: 10, bpm: 120,
    analysisResult: { duration: 10, bpm: 120, timeline: [], sections: [] }, lights, effects: [], globalEffects: [], pulseLock,
  })
  const L = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id, entityId: `light.${id}`, type: LightType.GoveeStrip, position: { x: 0, y: 0 }, ...extra })
  const loaded = normalizeShow(JSON.parse(JSON.stringify(raw([L('a', { pulseBand: 'bass' }), L('b', { pulseBand: 'treble' }), L('c', { pulseBand: 7 }), L('d', { pulseBand: null }), L('e'), L('f', { pulseBand: 'all' })]))))
  const bands = Object.fromEntries(loaded.lights.map(l => [l.id, l.pulseBand]))
  check('show load: valid bands kept (bass, all), invalid ones dropped, lights without one stay without', bands.a === 'bass' && bands.f === 'all' && bands.b === undefined && bands.c === undefined && bands.d === undefined && bands.e === undefined)
  check("show load: a dropped band leaves no key behind", loaded.lights.every(l => l.id === 'a' || l.id === 'f' || !('pulseBand' in l)))
  check('show load: loading the loaded show again changes nothing', eq(normalizeShow(JSON.parse(JSON.stringify(loaded))).lights, loaded.lights))
  const plain = normalizeShow(JSON.parse(JSON.stringify(raw([L('p'), L('q', { inShow: false })]))))
  check('show load: a show whose lights have no band loads exactly as before (same keys)', eq(plain.lights, [L('p'), L('q', { inShow: false })]))
  const withRouting = normalizeShow(JSON.parse(JSON.stringify(raw([L('a')], { enabled: true, bandRouting: 'auto' }))))
  check('show load: bandRouting auto is kept in the saved settings', withRouting.pulseLock?.bandRouting === 'auto' && withRouting.pulseLock.enabled)
  const noRouting = normalizeShow(JSON.parse(JSON.stringify(raw([L('a')], { enabled: true, scope: 'peaks', band: 'bass', highCeiling: false, allowBeatGrid: false, lightIds: [] }))))
  check('show load: a show saved before routing keeps its settings and gains no key (saved JSON is unchanged)', !('bandRouting' in (noRouting.pulseLock ?? {})) && JSON.stringify(noRouting.pulseLock) === JSON.stringify({ ...DEFAULT_PULSE_LOCK_SETTINGS, enabled: true, band: 'bass' }))
  const junkRouting = normalizeShow(JSON.parse(JSON.stringify(raw([L('a')], { enabled: true, bandRouting: 'sideways' }))))
  check('show load: a junk bandRouting becomes off (key dropped)', !('bandRouting' in (junkRouting.pulseLock ?? {})))
}

// ---------------------------------------------------------------------------------------------------------------
// 11. Step 3 stale state
{
  const rig = buildRig()
  const controls = (pulseLock: PulseLockSettings, lights: PlanSettingsInput['lights'] = rig): PlanSettingsInput =>
    ({ songKey: '640|100|1281', themeName: 'Advent', density: 'sparse', premade: true, variation: 1, allowDeviceEffects: false, pulseLock, sceneAllowlist: [], lights })
  const off = pulseSettings({})
  const auto = pulseSettings({ bandRouting: 'auto' })
  const sOff = planSettingsFor(controls(off))
  const sAuto = planSettingsFor(controls(auto))
  check("off: the snapshot has no pulseBands and no bandRouting key (identical to before)", !('pulseBands' in sOff) && !('bandRouting' in sOff.pulseLock))
  check('auto: the snapshot records the routing and the five resolved bands', sAuto.pulseLock.bandRouting === 'auto' && sAuto.pulseBands?.length === 5 && sAuto.pulseBands.find(b => b.id === STRIP_B)?.band === 'bass')
  check("changing Band routing off -> auto marks Step 3 stale ('pulse lock')", diffPlanSettings(sOff, sAuto).includes('pulse lock') && !arePlanSettingsEqual(sOff, sAuto))
  check('the same routing twice is not stale', arePlanSettingsEqual(sAuto, planSettingsFor(controls(auto))) && diffPlanSettings(sAuto, planSettingsFor(controls(auto, [...rig].reverse()))).length === 0)
  const overridden = rig.map(l => (l.id === STRIP_B ? { ...l, pulseBand: 'high' as const } : l))
  check("a light's band set in the editor marks Step 3 stale while routing is on (names the light)", diffPlanSettings(sAuto, planSettingsFor(controls(auto, overridden))).join('|') === 'pulse bands (Strip B)')
  check('...and does not while routing is off (it has no effect then)', arePlanSettingsEqual(sOff, planSettingsFor(controls(off, overridden))))
  const retyped = rig.map(l => (l.id === LAMP_SLOW ? { ...l, fixtureMeshType: 'tree' as const } : l))
  check('a change that moves a light to another automatic band (lamp post -> tree: mid -> bass) marks Step 3 stale', diffPlanSettings(sAuto, planSettingsFor(controls(auto, retyped))).join('|') === 'pulse bands (Lamp post)')
  const manual = pulseSettings({ bandRouting: 'manual' })
  check('manual with no override: the snapshot records the mode but no bands', planSettingsFor(controls(manual)).pulseBands === undefined && planSettingsFor(controls(manual)).pulseLock.bandRouting === 'manual')
  check('manual: an override is recorded and a change of it is stale', planSettingsFor(controls(manual, overridden)).pulseBands?.length === 1 && diffPlanSettings(planSettingsFor(controls(manual)), planSettingsFor(controls(manual, overridden))).join('|') === 'pulse bands (Strip B)')
  const hiddenStrip = rig.map(l => (l.id === STRIP_B ? { ...l, inShow: false } : l))
  check('a light switched out of the show is not in the recorded bands', planSettingsFor(controls(auto, hiddenStrip)).pulseBands?.every(b => b.id !== STRIP_B) === true)

  // a snapshot saved before routing: no bandRouting, no pulseBands
  const oldSnapshot = normalizePlanSettings({ showKey: 'k', themeName: 'Advent', density: 'sparse', premade: true, variation: 1, allowDeviceEffects: false, sceneAllowlist: [], pulseLock: { enabled: true, lightIds: [], scope: 'peaks', band: 'all', highCeiling: false, allowBeatGrid: false } as PulseLockSettings })
  const nowOff = normalizePlanSettings({ ...planSettingsFor(controls(pulseSettings({ scope: 'peaks' }))), showKey: 'k' })
  check('a snapshot saved before routing is not stale against routing off', diffPlanSettings(oldSnapshot, nowOff).length === 0)

  // the snapshot is saved with the show: round trip through the sanitizer keeps the bands
  const stored = sanitizeGeneratedShowSnapshot(JSON.parse(JSON.stringify({ settings: sAuto, effectCount: 3, callCount: 4, pulsesKept: 5, timelineHash: 'abcdef12' })))
  check('the saved snapshot keeps routing and the bands, and compares equal after reload', !!stored && arePlanSettingsEqual(stored.settings, sAuto) && stored.settings.pulseBands?.length === 5)
  const tampered = sanitizeGeneratedShowSnapshot(JSON.parse(JSON.stringify({ settings: { ...sAuto, pulseBands: [{ id: 'x', name: 'x', band: 'treble' }, { id: 7 }, null, { id: 'ok', name: 'ok', band: 'mid' }] }, effectCount: 3, callCount: 4, pulsesKept: 5, timelineHash: 'abcdef12' })))
  check('a tampered snapshot keeps only well-formed bands', tampered?.settings.pulseBands?.length === 1 && tampered.settings.pulseBands[0].id === 'ok')
}

// ---------------------------------------------------------------------------------------------------------------
// 13. review fix round
const withBandOn = (rig: Light[], id: string, band: Light['pulseBand']): Light[] => rig.map(l => (l.id === id ? { ...l, pulseBand: band } : l))
/** Broadband strength 3 is under the extractor's floor (8), so the all-notes pulse has nothing; only the bass band has a pattern. */
const bassOnlyOnsets = (): PulseOnset[] => truthBass.map(t => ({ time: t, strength: 3, pitchHz: 0, bassStrength: 90, midStrength: 6, highStrength: 4 }))
const gapsOk15 = (times: number[]) => times.slice(1).every((t, i) => t - times[i] >= 1.5 - 1e-6)

// 13.1 manual mode: a light with no override behaves exactly as without routing, even when another light has one
{
  const rigOv = withBandOn(buildRig(), STRIP_B, 'high')
  const others = [STRIP_LONG, SCONCE_FAST, LAMP_SLOW, LIFX_SCONCE]
  const inScope = SONG_100.sections.length
  // global band 'mid' has no pattern in this song, so a light that follows only the global band gets no pulse at all
  const mm = plan100(pulseSettings({ bandRouting: 'manual', band: 'mid' }), { lights: rigOv })
  const mmOff = plan100(pulseSettings({ band: 'mid' }), { lights: rigOv })
  const mmRep = mm.pulse as PulseLockReport
  check('manual + global band mid: the lights WITHOUT an override do not pulse (no all-notes fallback), exactly as with routing off',
    others.every(id => pulseCuesOf(mm.effects, id).length === 0) && others.every(id => eq(mm.effects.filter(e => e.lightId === id), mmOff.effects.filter(e => e.lightId === id))), others.map(id => pulseCuesOf(mm.effects, id).length).join(','))
  check("manual + global band mid: the one light with an override still pulses on its own band (the 'none' outcome: one light sits out while another pulses)",
    pulseCuesOf(mmOff.effects, STRIP_B).length === 0 && flashTimes(mm.effects, STRIP_B).length > 20 && flashTimes(mm.effects, STRIP_B).every(t => near(t, truthEighths, TOL)))
  check('manual + global band mid: no fallback is counted and the unrouted band is the only other one extracted (never all)',
    mmRep.bandFallbacks === 0 && eq(Object.keys(mmRep.bandExtractions ?? {}).sort(), ['high', 'mid']) && mmRep.bandExtractions?.mid === inScope && mmRep.bandExtractions?.high === inScope, JSON.stringify(mmRep.bandExtractions))
  check('manual + global band mid: the report lists only the routed light', eq(mmRep.bandRoutes?.map(r => r.lightId), [STRIP_B]))
  // nobody has a usable pulse (neither the routed light's band nor 'all' nor the global band): no cue at all, and the sections say why
  const bassOnly = bassOnlyOnsets()
  const none = plan100(pulseSettings({ bandRouting: 'manual', band: 'mid' }), { lights: rigOv, onsets: bassOnly })
  check("manual, nothing usable anywhere in the chain (strip on the highs, global mids, the all-notes pulse empty): no pulse anywhere, the show equals routing off, sections say there is no reliable pulse",
    none.effects.every(e => !e.parameters.pulseLock) && eq(none.effects, plan100(pulseSettings({ band: 'mid' }), { lights: rigOv, onsets: bassOnly }).effects)
    && (none.pulse as PulseLockReport).sections.every(s => s.status === 'no_pulse' && /No reliable (repeating )?pulse/.test(s.reason)), (none.pulse as PulseLockReport).sections.map(s => `${s.status}:${s.reason.slice(0, 40)}`).join(' | '))
  // with the global band 'all', the unrouted lights are exactly what routing off gives
  const mAll = plan100(pulseSettings({ bandRouting: 'manual' }), { lights: rigOv })
  const offAll = plan100(pulseSettings({}), { lights: rigOv })
  check("manual (global band all): every light without an override has exactly the cues it has with routing off",
    others.every(id => eq(mAll.effects.filter(e => e.lightId === id), offAll.effects.filter(e => e.lightId === id))) && (mAll.pulse as PulseLockReport).bandFallbacks === 0)
}

// 13.2 the whole fallback chain: own band, then all, then the global band (needs an analysis where 'all' finds nothing)
{
  const bassOnly = bassOnlyOnsets()
  const allAlone = plan100(pulseSettings({ band: 'all' }), { onsets: bassOnly })
  check('fixture: with that analysis the all-notes pulse finds nothing', allAlone.effects.every(e => !e.parameters.pulseLock))
  const r = plan100(pulseSettings({ bandRouting: 'auto', band: 'bass' }), { onsets: bassOnly })
  const globalBass = plan100(pulseSettings({ band: 'bass' }), { onsets: bassOnly })
  const rep = r.pulse as PulseLockReport
  check("fallback chain: the accent light (high) and the mid lights find nothing in their band or in 'all' and follow the global band (bass)",
    flashTimes(r.effects, SCONCE_FAST).length > 20 && eq(flashTimes(r.effects, SCONCE_FAST), flashTimes(globalBass.effects, SCONCE_FAST))
    && lifxCues(r.effects, LAMP_SLOW).length > 0 && eq(lifxCues(r.effects, LAMP_SLOW).map(e => [e.startTime, e.endTime]), lifxCues(globalBass.effects, LAMP_SLOW).map(e => [e.startTime, e.endTime])))
  check('fallback chain: the three fallback lights are counted in every pulsed section', (rep.bandFallbacks ?? 0) === 3 * rep.sections.filter(s => s.status === 'pulsed').length, String(rep.bandFallbacks))
  check('fallback chain: with the global band all, those lights have nothing to follow and sit out while the bass strips pulse',
    (() => {
      const g = plan100(pulseSettings({ bandRouting: 'auto', band: 'all' }), { onsets: bassOnly })
      return pulseCuesOf(g.effects, SCONCE_FAST).length === 0 && pulseCuesOf(g.effects, LAMP_SLOW).length === 0 && flashTimes(g.effects, STRIP_LONG).length > 20
    })())
}

// 13.3 the beat-grid pulse inside the chain (allowed by the user) when no band has a locked pattern
{
  const rand = mulberry32(99)
  const messy: PulseOnset[] = Array.from({ length: 70 }, () => ({
    time: Math.round((1 + rand() * 62) * 1000) / 1000, strength: 85, pitchHz: 0, bassStrength: 90, midStrength: 80, highStrength: 70,
  })).sort((a, b) => a.time - b.time)
  const without = plan100(pulseSettings({ bandRouting: 'auto' }), { onsets: messy })
  const grid = plan100(pulseSettings({ bandRouting: 'auto', allowBeatGrid: true }), { onsets: messy })
  const gridOff = plan100(pulseSettings({ allowBeatGrid: true }), { onsets: messy })
  const gRep = grid.pulse as PulseLockReport
  check('beat grid: no pattern in any band and the grid not allowed: nothing pulses', without.effects.every(e => !e.parameters.pulseLock))
  check('beat grid: allowed, every section follows the beat grid and every fast light flashes', gRep.sections.some(s => s.source === 'beatgrid' && s.status === 'pulsed')
    && [STRIP_LONG, STRIP_B, SCONCE_FAST].every(id => flashTimes(grid.effects, id).length > 10), [STRIP_LONG, STRIP_B, SCONCE_FAST].map(id => flashTimes(grid.effects, id).length).join(','))
  check('beat grid: the routed show with a grid-only analysis is the same show as routing off with the grid allowed', eq(grid.effects, gridOff.effects))
}

// 13.4 a LIFX lamp the user sets to 'high' is still held to its limits
{
  for (const mode of ['auto', 'manual'] as const) {
    const lights = withBandOn(buildRig(), LAMP_SLOW, 'high')
    const fw = plan100(pulseSettings({ bandRouting: mode }), { lights })
    const cues = lifxCues(fw.effects, LAMP_SLOW)
    check(`LIFX override high (${mode}): firmware pulse cues at least 1.5 s apart, and no per-note flash on a slow lamp`,
      cues.length > 0 && gapsOk15(cues.map(e => e.startTime)) && flashTimes(fw.effects, LAMP_SLOW).length === 0, String(cues.length))
    const noFw = plan100(pulseSettings({ bandRouting: mode }), { lights: lights.map(l => (l.id === LAMP_SLOW ? { ...l, supportedEffects: ['colorloop'] } : l)) })
    const flashes = flashTimes(noFw.effects, LAMP_SLOW)
    check(`LIFX override high (${mode}), no effect_pulse: discrete flashes at least 1.5 s apart although the eighths come every 0.3 s`, flashes.length > 5 && gapsOk15(flashes), String(flashes.length))
  }
  check('LIFX override high: the lamp follows the high stream (not the bass), thinned only by its spacing', (() => {
    const f = flashTimes(plan100(autoSettings, { lights: withBandOn(buildRig(), LAMP_SLOW, 'high').map(l => (l.id === LAMP_SLOW ? { ...l, supportedEffects: ['colorloop'] } : l)) }).effects, LAMP_SLOW)
    return f.length > 5 && f.every(t => near(t, truthEighths, TOL)) && f.some(t => near(t, truthOffBass, TOL))
  })())
}

// 13.5 Step 3 stale state with Pulse Lock off
{
  const rig = buildRig()
  const controls = (pulseLock: PulseLockSettings, lights: PlanSettingsInput['lights'] = rig): PlanSettingsInput =>
    ({ songKey: '640|100|1281', themeName: 'Advent', density: 'sparse', premade: true, variation: 1, allowDeviceEffects: false, pulseLock, sceneAllowlist: [], lights })
  const disabledAuto = pulseSettings({ enabled: false, bandRouting: 'auto' })
  const s = planSettingsFor(controls(disabledAuto))
  const edited = planSettingsFor(controls(disabledAuto, withBandOn(rig, STRIP_B, 'high')))
  check('Pulse Lock off + routing auto: the snapshot records no bands', !('pulseBands' in s) && s.pulseLock.bandRouting === 'auto' && s.pulseLock.enabled === false)
  check('Pulse Lock off: editing a light\'s pulse band does not mark Step 3 stale', arePlanSettingsEqual(s, edited) && diffPlanSettings(s, edited).length === 0)
  const on = planSettingsFor(controls(pulseSettings({ bandRouting: 'auto' })))
  const onEdited = planSettingsFor(controls(pulseSettings({ bandRouting: 'auto' }), withBandOn(rig, STRIP_B, 'high')))
  check('Pulse Lock on + routing auto: the same edit is stale (so the check above is not vacuous)', on.pulseBands !== undefined && !arePlanSettingsEqual(on, onEdited))
}

// 13.6 a light hidden from the 3D scene is judged by its LightType alone
{
  const base = (over: Partial<Light>): Light => ({ id: 'h', name: 'h', type: LightType.GoveeBulb, transportType: 'local_lan', entityId: 'light.h6008_h', position: { x: 0, y: 0 }, ...over })
  const bandAlone = (light: Light, placement?: Parameters<typeof autoPulseBand>[1]) => autoPulseBand(light, placement)
  check("hidden light (anchorId 'none') with a stale sconce mesh: mid by type, not high", bandAlone(base({ anchorId: 'none', fixtureMeshType: 'sconce' })) === 'mid')
  check("hidden light with a stale tree mesh: mid by type, not bass", bandAlone(base({ anchorId: 'none', fixtureMeshType: 'tree' })) === 'mid')
  check("hidden light (anchorId 'none') of type strip with a stale 0.5 m drawn strip: bass by type (length ignored)",
    bandAlone(base({ type: LightType.GoveeStrip, entityId: 'light.h6176_h', anchorId: 'none', fixtureMeshType: 'strip', stripPoints3d: [{ x: 0, y: 0, z: 0 }, { x: 0.5, y: 0, z: 0 }] })) === 'bass')
  check('hidden strip with a stale long strip: still bass, hidden bulb with a stale strip mesh: mid (not a strip)',
    bandAlone(base({ type: LightType.GoveeStrip, anchorId: 'none', stripPoints3d: [{ x: 0, y: 0, z: 0 }, { x: 8, y: 0, z: 0 }] })) === 'bass' && bandAlone(base({ anchorId: 'none', fixtureMeshType: 'strip' })) === 'mid')
  const hiddenPlacement = { anchorId: 'none', fixtureMeshType: 'sconce' as const, stripPoints3d: undefined }
  check("a placement with anchorId 'none' overrides the light's own mesh: mid", bandAlone(base({ fixtureMeshType: 'sconce' }), hiddenPlacement) === 'mid' && bandAlone(base({ fixtureMeshType: 'tree' }), hiddenPlacement) === 'mid')
  check("the same light placed (not hidden) still follows its fixture: sconce high, tree bass", bandAlone(base({ fixtureMeshType: 'sconce' })) === 'high' && bandAlone(base({ fixtureMeshType: 'tree' })) === 'bass')
  // end to end through the resolver, which builds the 'none' placement itself
  const hiddenInRig = [...buildRig(), base({ id: 'h2', name: 'Hidden', anchorId: 'none', fixtureMeshType: 'sconce' })]
  check('resolveBandRoutes: a hidden Govee bulb is mid even though its stale mesh says sconce', resolveBandRoutes(hiddenInRig.filter(l => l.id === 'h2'), 'auto', hiddenInRig)?.get('h2')?.band === 'mid')
}

// 13.7 inferred 3D anchors are resolved over the whole rig (the same set the 3D view uses)
{
  const post = { id: 'post-off', name: 'Spare lamp', type: LightType.GoveeBulb, transportType: 'local_lan', entityId: 'light.h6008_spare', position: { x: 0, y: 0 }, anchorId: 'yard_lamp_post', fixtureMeshType: 'lamp_post', inShow: false } as Light
  // no anchor of its own: alone it would be the yard lamp post (mid); with the post taken by the spare light it is the entryway sconce (high)
  const tall = { id: 'tall', name: 'Tall lamp', type: LightType.GoveeBulb, transportType: 'local_lan', entityId: 'light.h6008_tall', position: { x: 0, y: 0 } } as Light
  const lights = [...buildRig(), tall, post]
  const alone = resolveBandRoutes([tall], 'auto', [tall])?.get('tall')?.band
  const whole = resolveBandRoutes([tall], 'auto', lights)?.get('tall')?.band
  check('fixture: an unplaced light is the lamp post alone (mid) and the sconce once the post is taken (high)', alone === 'mid' && whole === 'high', `${alone} / ${whole}`)
  const r = plan100(autoSettings, { lights })
  check('applyPulseLock (via planShow): the routed band of the unplaced light matches the 3D view (placements resolved over the whole rig, including a light switched out of the show)',
    r.pulse?.bandRoutes?.find(b => b.lightId === 'tall')?.band === 'high', JSON.stringify(r.pulse?.bandRoutes?.find(b => b.lightId === 'tall')))
  const controls: PlanSettingsInput = { songKey: 'k', themeName: 'Advent', density: 'sparse', premade: true, variation: 1, allowDeviceEffects: false, pulseLock: autoSettings, sceneAllowlist: [], lights }
  check('the Step 3 snapshot records the same band for it', planSettingsFor(controls).pulseBands?.find(b => b.id === 'tall')?.band === 'high')
}

// 13.8 a new song after an old saved show
{
  const edited = { ...LEGACY_PULSE_LOCK_SETTINGS }
  check('new song: legacy "off" settings left over from an old show, untouched, become the new default (on, peaks, default ceiling, routing off)',
    eq(pulseLockForNewSong(LEGACY_PULSE_LOCK_SETTINGS, false), DEFAULT_PULSE_LOCK_SETTINGS) && pulseLockForNewSong(LEGACY_PULSE_LOCK_SETTINGS, false).enabled === true
    && pulseLockForNewSong(LEGACY_PULSE_LOCK_SETTINGS, false).scope === 'peaks' && !('bandRouting' in pulseLockForNewSong(LEGACY_PULSE_LOCK_SETTINGS, false)))
  check('new song: legacy settings the user touched since loading are kept', pulseLockForNewSong(edited, true) === edited && pulseLockForNewSong(edited, true).enabled === false)
  const custom = sanitizePulseLockSettings({ enabled: true, band: 'bass', bandRouting: 'auto' })
  check('new song: settings that are not the legacy ones are never replaced', pulseLockForNewSong(custom, false) === custom && pulseLockForNewSong(DEFAULT_PULSE_LOCK_SETTINGS, false) === DEFAULT_PULSE_LOCK_SETTINGS)
  const offButChanged = sanitizePulseLockSettings({ enabled: false, band: 'bass' })
  check('new song: a disabled Pulse Lock with other changed settings is not the legacy "off" and is kept', pulseLockForNewSong(offButChanged, false) === offButChanged)
  const result = pulseLockForNewSong(LEGACY_PULSE_LOCK_SETTINGS, false)
  check('new song: the reset is a copy (editing it cannot change the default)', result !== DEFAULT_PULSE_LOCK_SETTINGS && (result.lightIds.push('x'), DEFAULT_PULSE_LOCK_SETTINGS.lightIds.length === 0))

  const store = readSource('src/stores/timelineStore.ts')
  const uploader = readSource('src/components/AudioUploader.vue')
  const library = readSource('src/services/showLibraryService.ts')
  check('wiring (source text): analyzing a new song resets the settings right after the analysis is stored',
    /audioStore\.setAnalysisResult\(result\);[\s\S]{0,120}timelineStore\.resetPulseLockForNewSong\(\)/.test(uploader))
  check('wiring (source text): the store tracks user edits (updatePulseLock sets, setPulseLockSettings and a loaded snapshot clear) and the reset uses the pure helper',
    /updatePulseLock\(changes: Partial<PulseLockSettings>\) \{[\s\S]{0,200}?this\.pulseLockEdited = true/.test(store) && /setPulseLockSettings\(value: unknown\) \{[^}]*pulseLockEdited = false/.test(store)
    && /this\.pulseLock = s\.pulseLock;\s*this\.pulseLockEdited = false/.test(store) && /pulseLockForNewSong\(this\.pulseLock, this\.pulseLockEdited\)/.test(store))
  check('wiring (source text): loading a saved show still goes through setPulseLockSettings(safe.pulseLock) and never resets', /timelineStore\.setPulseLockSettings\(safe\.pulseLock\)/.test(library) && !/resetPulseLockForNewSong/.test(library))
}

// ---------------------------------------------------------------------------------------------------------------
// 12. wiring that cannot be bundled here (Vue components and Pinia stores): the source text
{
  const lightsStore = readSource('src/stores/lightsStore.ts')
  check('wiring (source text): the lights store validates pulseBand on load, add and update', /cleanLight = .*sanitizeLightPulseBand/.test(lightsStore) && /import \{ sanitizeLightPulseBand \}/.test(lightsStore))
  const controlsVue = readSource('src/components/ShowStyleControls.vue')
  const routingSelect = /<select[^>]*data-testid="pulse-band-routing"[^>]*>/.exec(controlsVue)?.[0] ?? ''
  check('wiring (source text): Step 3 has a Band routing select bound to the setting',
    routingSelect !== '' && /bandRouting: \(\$event\.target as HTMLSelectElement\)\.value as BandRoutingMode/.test(routingSelect))
  check('wiring (source text): without band data only the non-off options are disabled, the select itself never is (a saved routing can be switched Off)',
    !/disabled/.test(routingSelect) && /<option v-for="mode in BAND_ROUTING_MODES"[^>]*:disabled="!hasBands && mode !== 'off'"/.test(controlsVue) && /const hasBands = computed\(\(\) => onsetsHaveBandStrengths\(/.test(controlsVue))
  const canvasVue = readSource('src/components/LightCanvas.vue')
  check('wiring (source text): the light editor has a Pulse band select, loads it and saves it', /data-testid="edit-pulse-band"/.test(canvasVue) && /pulseBand: light\.pulseBand \?\? ''/.test(canvasVue) && /pulseBand: editLight\.value\.pulseBand \|\| undefined/.test(canvasVue))
  const models = readSource('src/types/models.ts')
  check("wiring (source text): Light has the optional pulseBand field", /pulseBand\?: 'all' \| 'bass' \| 'mid' \| 'high'/.test(models))
  const pkg = JSON.parse(readSource('package.json')) as { scripts: Record<string, string> }
  check('package.json has check:bandrouting', pkg.scripts['check:bandrouting'] === 'node scripts/check-installation.mjs scripts/bandrouting.checks.ts')
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
