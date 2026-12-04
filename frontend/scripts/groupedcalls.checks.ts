/**
 * Headless checks for grouped service calls (`groupCalls` on the YAML exporter). Run with `yarn check:groupedcalls`.
 * No network, no Home Assistant, no hardware: it generates scripts in memory and reads them back.
 *
 * What it proves: simultaneous identical `light.*` / `lifx.*` calls to `local_lan` lights become one call with an
 * `entity_id` list; different data, different tiers and scene calls are never merged; `local_lan` steps go ahead of
 * `relay_switch` / `cloud_iot` steps at the same timestamp; a Carol-like planned show has fewer calls and still
 * contains every original call exactly once (the grouped YAML expanded back equals the ungrouped call set, per
 * entity and in the same order); the default export is unchanged; and a mutation (one entity dropped from a group)
 * is caught.
 */
import { YamlGenerator } from '../src/services/yamlGenerator'
import { countServiceCalls, estimateServiceCalls } from '../src/services/showCallEstimate'
import { planShow } from '../src/services/planShow'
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

// ---------- reading a generated script back ----------
interface Call { t: number; service: string; entities: string[]; data: string }
const PHASE = 1_000_000

/** Reads the `- service:` steps of a single script (indent 2) with the show time of the delay before each. */
const readCalls = (yaml: string): Call[] => {
  const calls: Call[] = []
  let t = 0
  // The start-of-show turn-offs are -START_PHASE, the end-of-show turn-offs +END_PHASE, so neither is confused with a
  // cue at the same script time (a cue at 0 s runs after the start block; the end block runs after the last cue).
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

/** Every call expanded to one entry per entity, grouped by entity in script order. */
const perEntity = (calls: Call[]): Map<string, string[]> => {
  const map = new Map<string, string[]>()
  for (const call of calls) {
    for (const entity of call.entities) {
      map.set(entity, [...(map.get(entity) ?? []), `${call.t}|${call.service}|${call.data}`])
    }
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

const CONFIG: ExportConfig = { mqttTopic: 'fixture/topic', scriptName: 'Grouped Fixture', transitionSpeed: 0.3 }
const exportYaml = (lights: Light[], effects: Effect[], duration: number, groupCalls?: boolean): string =>
  new YamlGenerator().generateScriptOnly(lights, effects, groupCalls === undefined ? CONFIG : { ...CONFIG, groupCalls }, duration)

// ---------- small hand-built fixtures ----------
let n = 0
const light = (type: LightType, extra: Partial<Light> = {}): Light => {
  n++
  return {
    id: `l${n}`, name: `Light ${n}`, type, position: { x: 20 * n, y: 50 },
    entityId: `${type === LightType.GeenioSocket ? 'switch' : 'light'}.fx_${n}`, ...extra,
  }
}
let effectNo = 0
const color = (lightId: string, startTime: number, rgb: [number, number, number], extra: Partial<Effect['parameters']> = {}): Effect => ({
  id: `e${++effectNo}`, lightId, startTime, endTime: startTime + 2, type: EffectType.Color,
  parameters: { color: { r: rgb[0], g: rgb[1], b: rgb[2] }, brightness: 80, transition: 0, ...extra },
})
const RED: [number, number, number] = [255, 0, 0]
const BLUE: [number, number, number] = [0, 0, 255]
const timed = (calls: Call[]) => calls.filter(c => Math.abs(c.t) < PHASE / 2 && c.service !== 'light.turn_off' && c.service !== 'switch.turn_off')
const groupedCalls = (calls: Call[]) => calls.filter(c => c.entities.length > 1)

// 1. same colour, same time: one call with a list
{
  const a = light(LightType.GoveeStrip)
  const b = light(LightType.GoveeStrip)
  const effects = [color(a.id, 5, RED), color(b.id, 5, RED)]
  const off = timed(readCalls(exportYaml([a, b], effects, 10)))
  const on = timed(readCalls(exportYaml([a, b], effects, 10, true)))
  check('ungrouped: two lights, two cue calls', off.length === 2)
  check('grouped: two lights, same colour and time: one call', on.length === 1, JSON.stringify(on))
  check('grouped call lists both entities, sorted', JSON.stringify(on[0]?.entities) === JSON.stringify([a.entityId, b.entityId].sort()))
  const yaml = exportYaml([a, b], effects, 10, true)
  check('grouped YAML is an entity_id list', /entity_id:\n {8}- light\.fx_\d+\n {8}- light\.fx_\d+\n {4}data:/.test(yaml))
  check('grouped call counts as one call', countServiceCalls(yaml) === countServiceCalls(exportYaml([a, b], effects, 10)) - 1 - 2)
}

// 2. different colour: two calls
{
  const a = light(LightType.GoveeStrip)
  const b = light(LightType.GoveeStrip)
  const on = timed(readCalls(exportYaml([a, b], [color(a.id, 5, RED), color(b.id, 5, BLUE)], 10, true)))
  check('different colour: two calls, none grouped', on.length === 2 && groupedCalls(on).length === 0)
  const t = timed(readCalls(exportYaml([a, b], [color(a.id, 5, RED), color(b.id, 5.5, RED)], 10, true)))
  check('different time: two calls', t.length === 2 && groupedCalls(t).length === 0)
  const br = timed(readCalls(exportYaml([a, b], [color(a.id, 5, RED), color(b.id, 5, RED, { brightness: 55 })], 10, true)))
  check('different brightness: two calls', br.length === 2 && groupedCalls(br).length === 0)
  const tr = timed(readCalls(exportYaml([a, b], [color(a.id, 5, RED), color(b.id, 5, RED, { transition: 0.2 })], 10, true)))
  check('different transition: two calls', tr.length === 2 && groupedCalls(tr).length === 0)
}

// 3. tiers and integrations are never mixed; fast local_lan goes before slow local_lan, then relay and cloud
{
  const strip = light(LightType.GoveeStrip)
  const strip2 = light(LightType.GoveeStrip)
  const lamp = light(LightType.LifxBulb)
  const lamp2 = light(LightType.LifxBulb)
  const bulb = light(LightType.GoveeBulb) // cloud_iot
  const plug = light(LightType.GeenioSocket) // relay_switch
  const lights = [plug, bulb, lamp, strip, lamp2, strip2]
  const effects = [
    { ...color(plug.id, 5, RED), type: EffectType.OnOff, parameters: { state: true } },
    color(bulb.id, 5, RED),
    color(lamp.id, 5, RED),
    color(strip.id, 5, RED),
    color(lamp2.id, 5, RED),
    color(strip2.id, 5, RED),
  ] as Effect[]
  const calls = readCalls(exportYaml(lights, effects, 10, true)).filter(c => c.t === 5)
  const idx = (entity: string) => calls.findIndex(c => c.entities.includes(entity))
  check('integrations: govee_lan strips share one call', calls.some(c => c.entities.includes(strip.entityId) && c.entities.includes(strip2.entityId) && c.entities.length === 2))
  check('integrations: lifx lamps share one call with each other', calls.some(c => c.entities.includes(lamp.entityId) && c.entities.includes(lamp2.entityId) && c.entities.length === 2))
  check('integrations: a LIFX lamp is NEVER grouped with a Govee strip', !calls.some(c => c.entities.includes(strip.entityId) && c.entities.includes(lamp.entityId)))
  check('tiers: the cloud bulb is its own call even with identical data', calls.some(c => c.entities.length === 1 && c.entities[0] === bulb.entityId))
  check('tiers: the relay plug is its own call', calls.some(c => c.entities.length === 1 && c.entities[0] === plug.entityId))
  check('tiers: a call never mixes tiers or integrations', calls.every(c => {
    const tiers = new Set(c.entities.map(e => getTransportType(lights.find(l => l.entityId === e)!)))
    const integrations = new Set(c.entities.map(e => getLightIntegration(lights.find(l => l.entityId === e)!)))
    return tiers.size === 1 && integrations.size === 1
  }))
  check('ordering: fast local_lan (govee_lan) comes before slow local_lan (lifx), which comes before relay and cloud',
    idx(strip.entityId) < idx(lamp.entityId) && idx(lamp.entityId) < idx(plug.entityId) && idx(lamp.entityId) < idx(bulb.entityId),
    calls.map(c => c.entities.join('+')).join(' | '))
  check('latency class: govee_lan strip is fast, lifx lamp / cloud bulb / relay plug are slow',
    getLatencyClass(strip) === 'fast' && getLatencyClass(lamp) === 'slow' && getLatencyClass(bulb) === 'slow' && getLatencyClass(plug) === 'slow')
  // ungrouped keeps the original order (plug, bulb, lamp, strip, ...), so the reorder is the grouping option's doing
  const plain = readCalls(exportYaml(lights, effects, 10)).filter(c => c.t === 5)
  check('default export keeps the original order', plain[0].entities[0] === plug.entityId)

  // a strip switched to the cloud tier by its transport override is not grouped with a local strip
  const odd = light(LightType.GoveeStrip, { transportType: 'cloud_iot' })
  const mixed = timed(readCalls(exportYaml([strip, odd], [color(strip.id, 5, RED), color(odd.id, 5, RED)], 10, true)))
  check('a cloud-tier override is not grouped with a local light', mixed.length === 2 && groupedCalls(mixed).length === 0)
  const relayOdd = light(LightType.LifxBulb, { transportType: 'relay_switch' })
  const mixed2 = timed(readCalls(exportYaml([lamp, relayOdd], [color(lamp.id, 5, RED), color(relayOdd.id, 5, RED)], 10, true)))
  check('a relay-tier override is not grouped with a local light', mixed2.length === 2 && groupedCalls(mixed2).length === 0)
}

// 4. scene calls are never grouped
{
  const a = light(LightType.GoveeStrip, { hasSegments: true, segmentCount: 10, sceneEntityId: 'light.scene_a' })
  const b = light(LightType.GoveeStrip, { hasSegments: true, segmentCount: 10, sceneEntityId: 'light.scene_b' })
  const scene = (lightId: string): Effect => color(lightId, 5, RED, { nativeEffectName: 'Twinkle' })
  const split = timed(readCalls(exportYaml([a, b], [scene(a.id), scene(b.id)], 10, true)))
  check('strip scenes to different scene entities: two calls', split.length === 2 && groupedCalls(split).length === 0
    && JSON.stringify(split.map(c => c.entities[0]).sort()) === JSON.stringify(['light.scene_a', 'light.scene_b']), JSON.stringify(split))
  const c = light(LightType.GoveeStrip, { hasSegments: true, segmentCount: 10 })
  const d = light(LightType.GoveeStrip, { hasSegments: true, segmentCount: 10 })
  const same = timed(readCalls(exportYaml([c, d], [scene(c.id), scene(d.id)], 10, true)))
  check('identical scene calls on two strips are still not grouped', same.length === 2 && groupedCalls(same).length === 0)
  const lamp = light(LightType.LifxBulb)
  const lamp2 = light(LightType.LifxBulb)
  const music = (lightId: string): Effect => color(lightId, 5, RED, { lifxEffect: 'colorloop', lifxPeriod: 3 })
  const loops = timed(readCalls(exportYaml([lamp, lamp2], [music(lamp.id), music(lamp2.id)], 10, true)))
  check('lifx effect calls with identical data may group (no scene entity involved)', loops.some(c => c.service === 'lifx.effect_colorloop' && c.entities.length === 2))
}

// 5. a light's own order survives
{
  const a = light(LightType.GoveeStrip)
  const b = light(LightType.GoveeStrip)
  // b:BLUE, a:RED, a:BLUE all at one millisecond: a's BLUE must not jump ahead of a's RED
  const effects = [color(b.id, 5, BLUE), color(a.id, 5, RED), color(a.id, 5.0002, BLUE)]
  const off = readCalls(exportYaml([a, b], effects, 10))
  const on = readCalls(exportYaml([a, b], effects, 10, true))
  check('same-light order is kept when merging would reorder it', sameCallSet(off, on))
  const seq = perEntity(on).get(a.entityId)!.filter(s => !s.includes('turn_off'))
  // REPLACED: previously checked only .includes('255') on both, which matched both RED and BLUE
  check('same-light order: red before blue on the first light', seq.length === 2 && seq[0].includes('255, 0, 0') && seq[1].includes('0, 0, 255'), JSON.stringify(seq))
}

// 5b. B1: cloud scene (sceneEntityId) and music-mode select on a local strip get slow priority (after fast local & LIFX)
{
  const sceneStrip = light(LightType.GoveeStrip, { hasSegments: true, segmentCount: 10, sceneEntityId: 'light.wez_scene_strip', musicModeEntityId: 'select.wez_music_mode' })
  const fastStrip = light(LightType.GoveeStrip)
  const lamp = light(LightType.LifxBulb)
  // Put cloud scene first in input order at t=5; fast strip and LIFX at t=5 must be emitted ahead of the cloud scene
  const sceneCalls = timed(readCalls(exportYaml(
    [sceneStrip, lamp, fastStrip],
    [
      color(sceneStrip.id, 5, RED, { nativeEffectName: 'Twinkle' }),
      color(lamp.id, 5, BLUE),
      color(fastStrip.id, 5, RED),
    ],
    10,
    true
  )))
  const order = sceneCalls.map(c => c.entities[0])
  check('B1: local fast strip and LIFX precede a strip cloud scene entity at the same timestamp',
    order.length === 3 && order[0] === fastStrip.entityId && order[1] === lamp.entityId && order[2] === 'light.wez_scene_strip',
    JSON.stringify(order))

  // Music mode on a local strip: strip light.turn_on is fast (priority 0), select.select_option is slow (priority 2, after LIFX)
  const musicCalls = timed(readCalls(exportYaml(
    [sceneStrip, lamp],
    [
      color(sceneStrip.id, 5, RED, { goveeMusicMode: 'Energic' }),
      color(lamp.id, 5, BLUE),
    ],
    10,
    true
  )))
  const mOrder = musicCalls.map(c => `${c.service}:${c.entities[0]}`)
  check('B1/B2: music-mode strip light.turn_on runs fast (before LIFX) and select.select_option runs after LIFX',
    mOrder.length === 3
      && mOrder[0] === `light.turn_on:${sceneStrip.entityId}`
      && mOrder[1] === `light.turn_on:${lamp.entityId}`
      && mOrder[2] === 'select.select_option:select.wez_music_mode',
    JSON.stringify(mOrder))
}

// 5c. I5: brightness clamping, non-finite handling, lifxPeriod/lifxCycles validation, formatScriptForFile guard
{
  const strip = light(LightType.GoveeStrip)
  const lamp = light(LightType.LifxBulb)
  const clampedYaml = exportYaml(
    [strip, lamp],
    [
      color(strip.id, 1, RED, { brightness: 150 }),
      color(strip.id, 3, BLUE, { brightness: -20, pulseLock: true }),
      color(strip.id, 5, RED, { brightness: Number.NaN }),
      { id: 'bad-lifx', lightId: lamp.id, startTime: 2, endTime: 4, type: EffectType.Color, parameters: { color: { r: 255, g: 0, b: 0 }, brightness: 200, lifxEffect: 'pulse', lifxPeriod: -2, lifxCycles: -3 } },
      { id: 'bad-loop', lightId: lamp.id, startTime: 6, endTime: 8, type: EffectType.Color, parameters: { brightness: Number.POSITIVE_INFINITY, lifxEffect: 'colorloop', lifxPeriod: Number.NaN } },
    ],
    10,
    true
  )
  const calls = timed(readCalls(clampedYaml))
  const brightnesses = calls.flatMap(c => [...c.data.matchAll(/brightness: (-?\d+|NaN|Infinity)/g)].map(m => Number(m[1])))
  check('I5: all emitted brightness values are finite integers in 0..255',
    brightnesses.length >= 4 && brightnesses.every(b => Number.isFinite(b) && b >= 0 && b <= 255),
    JSON.stringify(brightnesses))
  const pulseCall = calls.find(c => c.service === 'lifx.effect_pulse')
  check('I5: negative lifxPeriod/lifxCycles fall back to positive values',
    !!pulseCall && /period: 0\.5\b/.test(pulseCall.data) && /cycles: 4\b/.test(pulseCall.data),
    pulseCall?.data)
  const loopCall = calls.find(c => c.service === 'lifx.effect_colorloop')
  check('I5: NaN lifxPeriod on colorloop falls back to 3',
    !!loopCall && /period: 3\b/.test(loopCall.data),
    loopCall?.data)
  let threw = false
  try { new YamlGenerator().formatScriptForFile('alias: x\nsequence: []', 'bad id\ninject: true') } catch { threw = true }
  check('S: formatScriptForFile rejects invalid scriptId', threw)
}

// 6. the default export has no list and does not depend on the option being absent
{
  const a = light(LightType.GoveeStrip)
  const b = light(LightType.GoveeStrip)
  const effects = [color(a.id, 5, RED), color(b.id, 5, RED)]
  const absent = exportYaml([a, b], effects, 10)
  const explicitOff = exportYaml([a, b], effects, 10, false)
  check('groupCalls omitted and groupCalls:false give the same YAML', absent === explicitOff)
  check('the default export never writes an entity_id list', !/entity_id:\n/.test(absent))
  check('estimateServiceCalls defaults to ungrouped and matches the export count', estimateServiceCalls(effects, [a, b], 10) === countServiceCalls(absent))
  check('estimateServiceCalls(groupCalls) matches the grouped export count', estimateServiceCalls(effects, [a, b], 10, undefined, undefined, true) === countServiceCalls(exportYaml([a, b], effects, 10, true)))
}

// 7. protected (note chase / pulse lock) cues are not filtered or turned into effect windows
{
  const a = light(LightType.GoveeStrip)
  // eight four-colour cues 0.3 s apart in one 3 s window normally become one built-in effect window (rainbow); flagged cues stay cues
  const palette: Array<[number, number, number]> = [RED, BLUE, [0, 255, 0], [255, 255, 0]]
  const burst = (extra: Partial<Effect['parameters']>) =>
    Array.from({ length: 8 }, (_, i) => ({ ...color(a.id, 6 + i * 0.3, palette[i % 4], { brightness: 100, ...extra }), endTime: 6 + i * 0.3 + 0.25 }))
  const plain = timed(readCalls(exportYaml([a], burst({}), 12)))
  check('control: an unflagged rapid burst becomes an effect window', plain.length === 1 && /effect:/.test(plain[0].data), JSON.stringify(plain))
  for (const flag of ['pulseLock', 'noteChase'] as const) {
    const flagged = timed(readCalls(exportYaml([a], burst({ [flag]: true } as Partial<Effect['parameters']>), 12)))
    check(`${flag} cues stay eight colour calls`, flagged.length === 8 && flagged.every(c => !/effect:/.test(c.data)), JSON.stringify(flagged.length))
  }
}

// ---------- Carol-like planned show on the stand-in rig ----------
const DURATION = 133
const BPM = 152
const beatLen = 60 / BPM
const STEP = 0.05
const ostinato = (): TimelinePoint[] => {
  const points: TimelinePoint[] = []
  for (let i = 0; i * STEP <= DURATION; i++) {
    const time = Math.round(i * STEP * 1000) / 1000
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

const advent = COLOR_THEMES.find(t => t.name === 'Advent')!
let planId = 0
const timeline = ostinato()
const sections = labelSections(timeline, splitSectionsByPhrase(deriveSections(timeline, DURATION), timeline, BPM, DURATION))
const plan = (variation: number) => {
  planId = 0
  return planShow({
    lights: rig, timeline, sections, bpm: BPM, duration: DURATION, theme: advent, density: 'sparse', premade: true,
    variation, allowDeviceEffects: false, newId: () => `plan_${++planId}`,
  })
}

const tierOf = (entity: string) => getTransportType(rig.find(l => l.entityId === entity)!)
const integrationOf = (entity: string) => getLightIntegration(rig.find(l => l.entityId === entity)!)
const carolReport: string[] = []
for (const variation of [1, 2, 3]) {
  const effects = plan(variation)
  const ungrouped = exportYaml(rig, effects, DURATION)
  const grouped = exportYaml(rig, effects, DURATION, true)
  const before = countServiceCalls(ungrouped)
  const after = countServiceCalls(grouped)
  carolReport.push(`variation ${variation}: ${effects.length} cues, ${before} calls ungrouped, ${after} grouped`)
  const off = readCalls(ungrouped)
  const on = readCalls(grouped)

  check(`carol v${variation}: grouping reduces the call count`, after < before, `${before} -> ${after}`)
  check(`carol v${variation}: the estimate counts a group as one call`, estimateServiceCalls(effects, rig, DURATION, undefined, undefined, true) === after
    && estimateServiceCalls(effects, rig, DURATION) === before)
  check(`carol v${variation}: grouped call count is the ungrouped count minus (members - 1) per group`,
    on.length === off.length - groupedCalls(on).reduce((sum, c) => sum + c.entities.length - 1, 0))
  check(`carol v${variation}: every original call appears exactly once in the grouped output`, sameCallSet(off, on))
  check(`carol v${variation}: the number of expanded (entity, call) pairs is unchanged`,
    off.reduce((s, c) => s + c.entities.length, 0) === on.reduce((s, c) => s + c.entities.length, 0))
  check(`carol v${variation}: at least one group exists`, groupedCalls(on).length > 0)
  check(`carol v${variation}: every group is local_lan only`, groupedCalls(on).every(c => c.entities.every(e => tierOf(e) === 'local_lan')))
  check(`carol v${variation}: every group is single-integration (never mixes govee_lan and lifx)`,
    groupedCalls(on).every(c => new Set(c.entities.map(integrationOf)).size === 1))
  check(`carol v${variation}: groups use light.* or lifx.* services only`, groupedCalls(on).every(c => /^(light|lifx)\./.test(c.service)))
  check(`carol v${variation}: no scene (effect:) call is grouped`, groupedCalls(on).every(c => !/effect:/.test(c.data)))
  check(`carol v${variation}: no entity appears twice in one group`, groupedCalls(on).every(c => new Set(c.entities).size === c.entities.length))
  check(`carol v${variation}: local_lan calls come before other tiers at the same timestamp`, (() => {
    const byTime = new Map<number, Call[]>()
    for (const call of on) byTime.set(call.t, [...(byTime.get(call.t) ?? []), call])
    for (const calls of byTime.values()) {
      let sawOther = false
      for (const call of calls) {
        const local = call.entities.length > 0 && call.entities.every(e => tierOf(e) === 'local_lan')
        if (!local) sawOther = true
        else if (sawOther) return false
      }
    }
    return true
  })())
  check(`carol v${variation}: grouped output is deterministic`, grouped === exportYaml(rig, plan(variation), DURATION, true))
  check(`carol v${variation}: default output has no entity_id list`, !/entity_id:\n/.test(ungrouped))
  check(`carol v${variation}: the YAML still opens and closes the show`, /Turn off all lights at start/.test(grouped) && /Turn off all lights at end/.test(grouped))
}

// mutation: drop one entity from a group and the equivalence check must fail
{
  const effects = plan(1)
  const off = readCalls(exportYaml(rig, effects, DURATION))
  const grouped = exportYaml(rig, effects, DURATION, true)
  const mutated = grouped.replace(/(entity_id:\n)( {8}- [^\n]+\n)( {8}- [^\n]+\n)/, '$1$2')
  check('mutation: the mutated YAML is different', mutated !== grouped)
  check('mutation: dropping one entity from a group is caught', !sameCallSet(off, readCalls(mutated)))
  const swapped = grouped.replace(/(entity_id:\n {8}- )(light\.rig_\d+)(\n {8}- )(light\.rig_\d+)/, '$1$2$3$2')
  check('mutation: a duplicated entity in place of another is caught', swapped !== grouped && !sameCallSet(off, readCalls(swapped)))
  const wrongTier = grouped.replace(/(entity_id:\n {8}- [^\n]+\n)( {8}- )([^\n]+)/, `$1$2${rig.find(l => getTransportType(l) === 'cloud_iot')!.entityId}`)
  check('mutation: swapping a cloud bulb into a group is caught', !sameCallSet(off, readCalls(wrongTier))
    && groupedCalls(readCalls(wrongTier)).some(c => c.entities.some(e => tierOf(e) !== 'local_lan')))
  const lifxEntity = rig.find(l => getLightIntegration(l) === 'lifx')!.entityId
  const mixedIntegration = grouped.replace(/(entity_id:\n {8}- light\.rig_1\n)( {8}- )([^\n]+)/, `$1$2${lifxEntity}`)
  check('mutation: swapping a LIFX lamp into a Govee strip group is caught', mixedIntegration !== grouped
    && groupedCalls(readCalls(mixedIntegration)).some(c => new Set(c.entities.map(integrationOf)).size > 1))
}

for (const line of carolReport) console.log(`Carol-like show on the stand-in rig (${rig.length} lights), ${line}`)
console.log(`grouped call checks: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
