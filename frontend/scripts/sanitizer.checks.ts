/**
 * Headless checks for the numeric-parameter sanitizer in `normalizeShow` (`clampParam` and `sanitizeParameters` in
 * `src/services/showNormalize.ts`, the validation `showLibraryService.loadShowIntoDesigner` and `importShowFile` run on every
 * saved or imported show) and for what the YAML generator does with hostile numbers. Run with `yarn check:sanitizer`.
 * No audio, no network, no Home Assistant, no hardware: everything runs in memory. `Math.random` throws.
 *
 * Bounds under test: brightness 0..100, transition 0..60, lifxPeriod 0.05..300 (zero or negative is dropped), lifxCycles an
 * integer 1..10000 (below 1 is dropped), speed / segmentSpeed / effectSpeed / pulseIntensity 0..100, pulseSpeed 0.1..20
 * (zero or negative is dropped), beatBlinkLights at most 200 ids (a non-string, empty or over-120-char id is dropped, not
 * truncated), nativeEffectName / goveeMusicMode cut to 120 chars, segmentColors at most 64 entries.
 *
 * Every assertion compares against an explicit expected value, so it fails when the code under test changes: a mutation of
 * `clampParam` (a widened bound, a missing round, a dropped guard) trips the matching assertions. The exported-YAML section
 * runs a hostile show through the real normalizer and the real generator, and also hands the raw hostile numbers straight to
 * the generator (the second line of defence), and scans every export form for brightness outside 0..255 and for a period
 * that is not positive. The scanner is proved able to fail on a poisoned text.
 */
import { YamlGenerator, type GeneratorExportConfig } from '../src/services/yamlGenerator'
import { normalizeShow, type SavedShow } from '../src/services/showNormalize'
import {
  EffectType, LightType, type Effect, type Light, type TimelinePoint,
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

type Params = Effect['parameters']

// ---------- a saved show, the way the library stores it ----------
const DURATION = 60
const timeline: TimelinePoint[] = Array.from({ length: 120 }, (_, i) => ({
  time: i * 0.5, beat: i % 2 === 0, bass: 40 + (i % 5) * 10, mid: 30, high: 20, volume: 50,
}))
const analysis = { duration: DURATION, bpm: 120, timeline, sections: [] as never[] }

const lifx: Light = {
  id: 'lifx-1', name: 'Lifx 1', entityId: 'light.lifx_1', type: LightType.LifxBulb,
  position: { x: 50, y: 50 }, supportedEffects: ['pulse', 'colorloop', 'morph', 'flame'],
}
const strip: Light = {
  id: 'strip-1', name: 'Strip 1', entityId: 'light.strip_1', type: LightType.GoveeStrip,
  position: { x: 150, y: 50 }, hasSegments: true, segmentCount: 10,
}
const lights: Light[] = [lifx, strip]

const buildSaved = (effects: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'show_sanitizer_fixture', name: 'Sanitizer Fixture', updatedAt: '2026-12-03T00:00:00.000Z',
  audioFileName: 'sanitizer.mp3', duration: DURATION, bpm: 120, analysisResult: analysis,
  lights, effects, globalEffects: [], mqttTopic: 'fixture/topic', ...extra,
})
const effectWith = (parameters: unknown, id = 'e1', lightId = 'lifx-1'): Record<string, unknown> => ({
  id, lightId, startTime: 4, endTime: 8, type: EffectType.Pulse, parameters,
})
/** The saved file is JSON: a JSON round trip (as IndexedDB / the .lightshow.json file does) before the loader's sanitizer. */
const roundTrip = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T
const sanitize = (parameters: unknown, viaJson = true): Params => {
  const raw = buildSaved([effectWith(viaJson ? roundTrip(parameters) : parameters)])
  return normalizeShow(viaJson ? roundTrip(raw) : raw).effects[0].parameters
}
const stable = (value: unknown): string =>
  JSON.stringify(value, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, (v as Record<string, unknown>)[k]]))
    : v))

// ---------- 1. numeric bounds: [input, expected] where undefined means "dropped" ----------
type Case = [unknown, number | undefined]
const NUMERIC: Record<string, Case[]> = {
  brightness: [[-5, 0], [-1e9, 0], [0, 0], [0.5, 0.5], [55.5, 55.5], [100, 100], [100.5, 100], [150, 100], [1e9, 100]],
  transition: [[-1, 0], [0, 0], [0.3, 0.3], [30, 30], [60, 60], [60.5, 60], [1e9, 60]],
  lifxPeriod: [[-3, undefined], [0, undefined], [0.01, 0.05], [0.05, 0.05], [0.5, 0.5], [3, 3], [300, 300], [301, 300], [1e9, 300]],
  lifxCycles: [
    [-4, undefined], [0, undefined], [0.5, undefined], [0.999, undefined], [1, 1], [2.4, 2], [2.5, 3], [7, 7],
    [10000, 10000], [10000.4, 10000], [10001, 10000], [1e9, 10000],
  ],
  speed: [[-1, 0], [0, 0], [5, 5], [100, 100], [101, 100], [1e9, 100]],
  segmentSpeed: [[-1, 0], [0, 0], [5, 5], [100, 100], [101, 100], [1e9, 100]],
  effectSpeed: [[-1, 0], [0, 0], [5, 5], [100, 100], [101, 100], [1e9, 100]],
  pulseIntensity: [[-1, 0], [0, 0], [60, 60], [100, 100], [101, 100], [1e9, 100]],
  pulseSpeed: [[-1, undefined], [0, undefined], [0.05, 0.1], [0.1, 0.1], [2, 2], [20, 20], [20.5, 20], [1e9, 20]],
}
for (const [key, cases] of Object.entries(NUMERIC)) {
  for (const [input, expected] of cases) {
    const out = sanitize({ [key]: input })
    const got = (out as Record<string, unknown>)[key]
    if (expected === undefined) {
      check(`${key}=${input}: dropped`, !(key in out), `got ${String(got)}`)
    } else {
      check(`${key}=${input}: becomes ${expected}`, got === expected, `got ${String(got)}`)
    }
  }
}

// ---------- 2. non-finite and wrong-typed values are dropped (every numeric key) ----------
{
  const nonFinite: unknown[] = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]
  const wrongTyped: unknown[] = ['50', '', 'NaN', true, false, null, {}, [], [5], () => 5]
  for (const key of Object.keys(NUMERIC)) {
    for (const bad of nonFinite) {
      // NaN / Infinity cannot survive JSON (they become null), so an imported object is checked as is, with no round trip
      const out = sanitize({ [key]: bad }, false)
      check(`${key}=${String(bad)} (in-memory): dropped`, !(key in out), `got ${String((out as Record<string, unknown>)[key])}`)
    }
    for (const bad of wrongTyped) {
      const out = sanitize({ [key]: bad }, false)
      check(`${key}=${typeof bad}:${String(typeof bad === 'object' ? JSON.stringify(bad) : bad)} (wrong type): dropped`,
        !(key in out), `got ${String((out as Record<string, unknown>)[key])}`)
    }
    // the same values after a JSON round trip (NaN/Infinity -> null)
    const out = sanitize({ [key]: Number.NaN })
    check(`${key}=NaN after JSON (null): dropped`, !(key in out))
  }
  // the whole numeric set at once: a hostile effect keeps nothing, and its neighbour keeps its own values
  const all = Object.fromEntries(Object.keys(NUMERIC).map(k => [k, Number.POSITIVE_INFINITY]))
  const raw = buildSaved([
    effectWith({ ...all, color: { r: 1, g: 2, b: 3 }, state: true }, 'bad'),
    effectWith({ brightness: 42, lifxPeriod: 1.5, lifxCycles: 4 }, 'good'),
  ])
  const effects = normalizeShow(raw).effects
  check('all keys non-finite: only color and state remain', stable(effects[0].parameters) === stable({ color: { r: 1, g: 2, b: 3 }, state: true }), stable(effects[0].parameters))
  check('a hostile effect does not change its neighbour', stable(effects[1].parameters) === stable({ brightness: 42, lifxPeriod: 1.5, lifxCycles: 4 }), stable(effects[1].parameters))
}

// ---------- 3. lifxCycles is always an integer ----------
{
  let allInteger = true
  let bad = ''
  for (const n of [1, 1.1, 1.49, 1.5, 2.5, 3.7, 99.99, 9999.5, 10000.4, 10001, 123456.789, 1e12]) {
    const v = sanitize({ lifxCycles: n }).lifxCycles
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 10000) { allInteger = false; bad = `${n} -> ${String(v)}` }
  }
  check('lifxCycles: always an integer in 1..10000', allInteger, bad)
  check('lifxCycles: 2.5 rounds to 3 (Math.round)', sanitize({ lifxCycles: 2.5 }).lifxCycles === 3)
}

// ---------- 4. beatBlinkLights ----------
{
  const ids = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `light.blink_${from + i}`)
  const out = (value: unknown) => sanitize({ beatBlinkLights: value }).beatBlinkLights
  const big = ids(250)
  const t = out(big)
  check('beatBlinkLights: 250 ids are cut to 200', t?.length === 200, `got ${t?.length}`)
  check('beatBlinkLights: the first 200 survive in order', stable(t) === stable(big.slice(0, 200)))
  check('beatBlinkLights: 200 ids pass unchanged', stable(out(ids(200))) === stable(ids(200)))
  check('beatBlinkLights: 201 ids are cut to 200', out(ids(201))?.length === 200)
  check('beatBlinkLights: 5000 ids are cut to 200', out(ids(5000))?.length === 200)
  const long120 = 'l'.repeat(120)
  const long121 = 'l'.repeat(121)
  check('beatBlinkLights: a 120-char id is kept whole', stable(out([long120])) === stable([long120]))
  check('beatBlinkLights: a 121-char id is dropped (not truncated)', stable(out(['light.a', long121, 'light.b'])) === stable(['light.a', 'light.b']))
  check('beatBlinkLights: a 100000-char id is dropped', stable(out(['light.a', 'x'.repeat(100000)])) === stable(['light.a']))
  check('beatBlinkLights: empty, number, null, object and array entries are dropped',
    stable(out(['light.a', '', 7, null, {}, ['light.b'], true, 'light.c'])) === stable(['light.a', 'light.c']))
  // invalid entries are removed before the cap, so they do not use up the 200 slots
  const mixed = [...Array.from({ length: 100 }, () => 7), ...ids(250)]
  check('beatBlinkLights: invalid entries are filtered before the cap', stable(out(mixed)) === stable(ids(200)))
  check('beatBlinkLights: an empty list stays an empty list', stable(out([])) === stable([]))
  for (const notArray of ['light.a', 5, null, {}, true]) {
    check(`beatBlinkLights: ${JSON.stringify(notArray)} (not an array) is dropped`, !('beatBlinkLights' in sanitize({ beatBlinkLights: notArray })))
  }
  // other bounded strings and lists
  const name = sanitize({ nativeEffectName: 'n'.repeat(500), goveeMusicMode: 'g'.repeat(500) })
  check('nativeEffectName is cut to 120 chars', name.nativeEffectName?.length === 120)
  check('goveeMusicMode is cut to 120 chars', name.goveeMusicMode?.length === 120)
  check('nativeEffectName: a non-string is dropped', !('nativeEffectName' in sanitize({ nativeEffectName: 5 })))
  const colors = Array.from({ length: 100 }, (_, i) => ({ r: i, g: 0, b: 0 }))
  check('segmentColors: 100 colours are cut to 64', sanitize({ segmentColors: colors }).segmentColors?.length === 64)
  const clamped = sanitize({ color: { r: 999, g: -4, b: 1.6 }, segmentColors: [{ r: 300, g: 'x', b: null }, 'bad', null] })
  check('color channels are clamped to integers 0..255, a bad one becomes 255',
    stable(clamped.color) === stable({ r: 255, g: 0, b: 2 }) && stable(clamped.segmentColors) === stable([{ r: 255, g: 255, b: 255 }]),
    stable([clamped.color, clamped.segmentColors]))
}

// ---------- 5. in-range values and shows without these parameters are unchanged ----------
{
  const inRange: Params = {
    color: { r: 12, g: 200, b: 255 }, brightness: 73.5, state: true, speed: 4, segmentSpeed: 6, effectSpeed: 8, transition: 0.3,
    pulseSpeed: 2, pulseIntensity: 60, pulseType: 'brightness', lifxEffect: 'pulse', lifxPeriod: 1.25, lifxCycles: 6, lifxMode: 'strobe',
    beatBlinkEnabled: true, beatBlinkMode: 'group', beatBlinkLights: ['light.a', 'light.b'], nativeEffectName: 'Candlelight',
    noteChase: true, pulseLock: true, pulseFlash: true,
  }
  const out = sanitize(inRange)
  check('in-range parameters pass through unchanged', stable(out) === stable(inRange), `${stable(out)}\nvs ${stable(inRange)}`)
  // the boundary values themselves
  const edges: Params = { brightness: 100, transition: 60, lifxPeriod: 300, lifxCycles: 10000, speed: 100, pulseSpeed: 20, pulseIntensity: 0 }
  check('values exactly on a bound pass through unchanged', stable(sanitize(edges)) === stable(edges))
  const lowEdges: Params = { brightness: 0, transition: 0, lifxPeriod: 0.05, lifxCycles: 1, speed: 0, pulseSpeed: 0.1 }
  check('values exactly on a lower bound pass through unchanged', stable(sanitize(lowEdges)) === stable(lowEdges))

  // a show with none of the bounded parameters, plus a saved show of ordinary values: the effects and lights survive as saved
  const plain = [
    { id: 'p1', lightId: 'lifx-1', startTime: 1, endTime: 2, type: EffectType.Color, parameters: { color: { r: 255, g: 0, b: 0 }, state: true } },
    { id: 'p2', lightId: 'strip-1', startTime: 2, endTime: 3, type: EffectType.OnOff, parameters: { state: false } },
    { id: 'p3', lightId: 'strip-1', startTime: 3, endTime: 4, type: EffectType.Rainbow, parameters: {} },
  ]
  const savedPlain = roundTrip(buildSaved(plain))
  const loadedPlain = normalizeShow(roundTrip(savedPlain))
  check('a show with no bounded parameters: effects are unchanged', stable(loadedPlain.effects) === stable(plain), stable(loadedPlain.effects))
  check('a show with no bounded parameters: lights are unchanged', stable(loadedPlain.lights) === stable(lights))
  check('a show with no bounded parameters: it loads again identically (idempotent)', stable(normalizeShow(roundTrip(loadedPlain))) === stable(loadedPlain))

  const ordinary: unknown[] = []
  for (let n = 0; n < 60; n++) {
    ordinary.push({
      id: `o${n}`, lightId: n % 2 ? 'lifx-1' : 'strip-1', startTime: n, endTime: n + 0.9, type: EffectType.Color,
      parameters: { color: { r: n * 4, g: 255 - n * 4, b: 128 }, brightness: 20 + n, state: true, speed: 1 + (n % 9), segmentSpeed: 1 + (n % 9),
        effectSpeed: 1 + (n % 9), pulseSpeed: 2, pulseIntensity: 60, pulseType: 'brightness', transition: 0.3 },
    })
  }
  const loadedOrdinary = normalizeShow(roundTrip(buildSaved(ordinary)))
  check('ordinary saved effects (in-range numbers) load unchanged', stable(loadedOrdinary.effects) === stable(ordinary))
  // the sanitized show is what the library would store again: loading it twice changes nothing
  check('a sanitized show is stable under a second load', stable(normalizeShow(roundTrip(loadedOrdinary)).effects) === stable(loadedOrdinary.effects))
}

// ---------- 6. exported YAML never carries a brightness outside 0..255 or a non-positive period ----------
const CONFIG: GeneratorExportConfig = { mqttTopic: 'fixture/topic', scriptName: 'Sanitizer Fixture', transitionSpeed: 0.3 }
const CANVAS = { width: 800, height: 400 }

/** Hostile numbers on every cue type that turns into a brightness or a LIFX period. */
const HOSTILE = [
  1e9, -1e9, 150, -5, 100.5, 0, 1e-9, -0.0001, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 300, 301, 1e9 + 0.5, 25.5, 2.55,
]
const hostileEffects = (): Effect[] => {
  const effects: Effect[] = []
  let n = 0
  for (const value of HOSTILE) {
    const base = 1 + (n % 20) * 2
    const make = (type: EffectType, lightId: string, parameters: Params, offset: number): Effect => ({
      id: `h${n++}`, lightId, type, startTime: base + offset, endTime: base + offset + 1.5, parameters,
    })
    effects.push(
      make(EffectType.Pulse, 'lifx-1', { lifxEffect: 'pulse', lifxPeriod: value, lifxCycles: value, brightness: value, color: { r: 255, g: 0, b: 0 }, lifxMode: 'strobe' }, 0),
      make(EffectType.Colorloop, 'lifx-1', { lifxEffect: 'colorloop', lifxPeriod: value, brightness: value }, 0.2),
      make(EffectType.Colorloop, 'lifx-1', { lifxEffect: 'morph', lifxPeriod: value, brightness: value }, 0.4),
      make(EffectType.Colorloop, 'lifx-1', { lifxEffect: 'flame', lifxPeriod: value, brightness: value }, 0.6),
      make(EffectType.Color, 'lifx-1', { color: { r: 0, g: 255, b: 0 }, brightness: value, transition: value, state: true }, 0.8),
      make(EffectType.Brightness, 'strip-1', { brightness: value, color: { r: 0, g: 0, b: 255 }, state: true }, 0),
      make(EffectType.Color, 'strip-1', { color: { r: 255, g: 255, b: 0 }, brightness: value, state: true }, 0.5),
      make(EffectType.Pulse, 'strip-1', { pulseSpeed: value, pulseIntensity: value, pulseType: 'brightness', brightness: value }, 0.9),
    )
  }
  return effects
}

interface YamlFinding { key: string; value: string }
/** Every `brightness*:` and `period:` value in an export that breaks the invariant (brightness outside 0..255, period not > 0). */
const scanYaml = (text: string): { brightness: number; period: number; cycles: number; bad: YamlFinding[] } => {
  const bad: YamlFinding[] = []
  let brightness = 0
  let period = 0
  let cycles = 0
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(brightness\w*|period|cycles):\s*(.*?)\s*$/.exec(line)
    if (!m) continue
    const [, key, value] = m
    const n = Number(value)
    if (key === 'period') {
      period++
      if (!Number.isFinite(n) || !(n > 0)) bad.push({ key, value })
    } else if (key === 'cycles') {
      cycles++
      if (!Number.isInteger(n) || n < 1) bad.push({ key, value })
    } else {
      brightness++
      if (!Number.isFinite(n) || n < 0 || n > 255) bad.push({ key, value })
    }
  }
  return { brightness, period, cycles, bad }
}

const exportsOf = (effects: Effect[]): Record<string, string> => {
  const out: Record<string, string> = {}
  for (const group of [false, true]) {
    const config = { ...CONFIG, groupCalls: group }
    const tag = group ? ' grouped' : ''
    const gen = () => new YamlGenerator()
    out[`script${tag}`] = gen().generateScriptOnly(lights, effects, config, DURATION, [], CANVAS)
    out[`automation${tag}`] = gen().generateAutomation(lights, effects, config, DURATION, [], CANVAS)
    const per = gen().generatePerLightScripts(lights, effects, config, DURATION, [], CANVAS)
    out[`per-light${tag}`] = [per.coordinatorScript, per.automation, ...per.lightScripts.map(s => s.script)].join('\n---\n')
    const lanes = gen().generateTwoLaneScripts(lights, effects, config, DURATION, [], CANVAS)
    out[`two-lane${tag}`] = `${lanes.fastScript}\n---\n${lanes.slowScript}`
  }
  return out
}

{
  const rawEffects = hostileEffects()
  // (a) the real path: a saved show (JSON, so NaN/Infinity become null) -> normalizeShow -> generator
  const saved = buildSaved(roundTrip(rawEffects))
  const loaded = normalizeShow(roundTrip(saved))
  check('hostile show: it still loads (the effects are kept, only their numbers are repaired)', loaded.effects.length === rawEffects.length, `${loaded.effects.length}/${rawEffects.length}`)
  // (b) an imported object that still holds NaN/Infinity (no JSON in between) through the same sanitizer
  const loadedInMemory = normalizeShow(buildSaved(rawEffects))
  check('hostile show (in-memory NaN/Infinity): it loads and keeps every effect', loadedInMemory.effects.length === rawEffects.length)
  const paths: Array<[string, Effect[]]> = [
    ['saved show -> normalizeShow', loaded.effects],
    ['in-memory import -> normalizeShow', loadedInMemory.effects],
    ['raw hostile numbers straight to the generator', rawEffects],
  ]
  for (const [label, effects] of paths) {
    const exported = exportsOf(effects)
    let brightnessLines = 0
    let periodLines = 0
    let cycleLines = 0
    for (const [form, text] of Object.entries(exported)) {
      const scan = scanYaml(text)
      brightnessLines += scan.brightness
      periodLines += scan.period
      cycleLines += scan.cycles
      check(`${label} [${form}]: no brightness outside 0..255, no non-positive period or cycles`, scan.bad.length === 0,
        scan.bad.slice(0, 5).map(b => `${b.key}: ${b.value}`).join(', '))
      check(`${label} [${form}]: the export carries no NaN, Infinity or undefined`, !/\b(NaN|Infinity|undefined)\b/.test(text))
    }
    // the fixture must reach the lines the scan looks at, or the scan above proves nothing
    check(`${label}: the scan saw brightness lines (${brightnessLines})`, brightnessLines >= 100)
    check(`${label}: the scan saw LIFX period lines (${periodLines})`, periodLines >= 20)
    check(`${label}: the scan saw LIFX cycles lines (${cycleLines})`, cycleLines >= 10)
  }
  // a brightness of 100 is 255 in Home Assistant and 0 stays 0, so the clamp is not just "drop the line"
  const clampedExport = exportsOf([
    { id: 'c1', lightId: 'lifx-1', type: EffectType.Color, startTime: 2, endTime: 4, parameters: { color: { r: 1, g: 2, b: 3 }, brightness: 1e9 } },
  ])
  check('a 1e9 brightness exports as 255 (clamped, not dropped) in the script', /brightness: 255\b/.test(clampedExport.script))

  // the scanner can fail: a poisoned export is flagged, a clean one is not
  const poisoned = `${exportsOf(loaded.effects).script}\n    brightness: 300\n    brightness: -1\n    period: 0\n    period: -2\n    period: nan\n    cycles: 2.5\n`
  const scan = scanYaml(poisoned)
  check('scanner: flags brightness 300 and -1, period 0 / -2 / nan and cycles 2.5', scan.bad.length === 6, JSON.stringify(scan.bad))
  check('scanner: a clean export has no findings', scanYaml(exportsOf(loaded.effects).script).bad.length === 0)
}

console.log(`sanitizer checks: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
