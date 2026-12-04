/**
 * Headless checks for the two-lane export (ADR-009, `generateTwoLaneScripts`). Run with `yarn check:lanes`.
 * No network, no Home Assistant, no hardware: it generates scripts in memory and reads them back.
 *
 * What it proves: Govee LAN strips (latency class fast) land in the fast lane script and LIFX lamps, cloud, relay and
 * unknown-integration lights land in the slow lane script; no call group mixes integrations; the coordinator keeps the
 * song script id, starts both lanes in one `parallel` block and every script anchors to the same `show_start_ts`
 * definition; the union of the two lanes expands to exactly the grouped single-script call set with identical absolute
 * times; both lanes open and close the show with turn-offs; the script ids are `<id>`, `<id>_fast`, `<id>_slow` and are
 * accepted by the write guard's show-graph rules; the call estimate equals the generated YAML; and mutations (a LIFX
 * call moved into the fast lane, a strip call moved into the slow lane, a wrong coordinator target, a lane without its
 * end-of-show turn-off) are caught.
 */
import { YamlGenerator, TWO_LANE_SUFFIX } from '../src/services/yamlGenerator'
import { countLaneCalls, countServiceCalls, estimateLaneCalls, estimateServiceCalls } from '../src/services/showCallEstimate'
import { planShowDetailed } from '../src/services/planShow'
import { DEFAULT_PULSE_LOCK_SETTINGS } from '../src/services/pulseLock'
import { deriveSections, labelSections, splitSectionsByPhrase } from '../src/services/songStructure'
import {
  COLOR_THEMES, EffectType, LightType, getLatencyClass, getLightIntegration,
  type Effect, type ExportConfig, type Light, type TimelinePoint,
} from '../src/types/models'
import {
  computeShowPlan, extractChildScriptIds, isPrefixId, isShowScriptConfig,
  type DiscoveryResult,
} from '../src/services/haShowGraph'
import { DEFAULTS } from '../src/services/installationSettings'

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

/** Reads the `- service:` steps of one script (indent 2) with the show time of the delay before each. */
const readCalls = (yaml: string): Call[] => {
  const calls: Call[] = []
  let t = 0
  let phase = 0 // start-of-show turn-offs are -PHASE, end-of-show turn-offs +PHASE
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

/** Every call expanded to one entry per entity, sorted by time, so two scripts can be compared whatever their order. */
const perEntity = (calls: Call[]): Map<string, string[]> => {
  const map = new Map<string, Array<{ t: number; key: string }>>()
  calls.forEach((call, index) => {
    for (const entity of call.entities) {
      map.set(entity, [...(map.get(entity) ?? []), { t: call.t, key: `${call.t}|${call.service}|${call.data}|${String(index).padStart(6, '0')}` }])
    }
  })
  const out = new Map<string, string[]>()
  for (const [entity, list] of map) {
    // same time keeps script order; the trailing index is dropped before comparing
    out.set(entity, list.sort((a, b) => a.t - b.t || a.key.localeCompare(b.key)).map(item => item.key.replace(/\|\d{6}$/, '')))
  }
  return out
}
const sameCallSet = (a: Call[], b: Call[]): boolean => {
  const x = perEntity(a)
  const y = perEntity(b)
  if (x.size !== y.size) return false
  for (const [entity, list] of x) if (JSON.stringify(list) !== JSON.stringify(y.get(entity))) return false
  return true
}

const PREFIX = DEFAULTS.scriptPrefix
const CONFIG: ExportConfig = { mqttTopic: 'fixture/topic', scriptName: 'Lane Fixture', transitionSpeed: 0.3 }
const generator = new YamlGenerator(PREFIX)
const singleGrouped = (lights: Light[], effects: Effect[], duration: number, config: ExportConfig = CONFIG): string =>
  new YamlGenerator(PREFIX).generateScriptOnly(lights, effects, { ...config, groupCalls: true }, duration)
const twoLane = (lights: Light[], effects: Effect[], duration: number, config: ExportConfig = CONFIG) =>
  new YamlGenerator(PREFIX).generateTwoLaneScripts(lights, effects, config, duration)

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
const color = (lightId: string, startTime: number, rgb: [number, number, number], extra: Partial<Effect['parameters']> = {}, length = 2): Effect => ({
  id: `e${++effectNo}`, lightId, startTime, endTime: startTime + length, type: EffectType.Color,
  parameters: { color: { r: rgb[0], g: rgb[1], b: rgb[2] }, brightness: 80, transition: 0, ...extra },
})
const RED: [number, number, number] = [255, 0, 0]
const BLUE: [number, number, number] = [0, 0, 255]
const GREEN: [number, number, number] = [0, 255, 0]

const isFast = (l: Light) => getLatencyClass(l) === 'fast'

/** Everything a correct two-lane export must satisfy; returns the problems found (empty when it is right). */
const laneProblems = (fastYaml: string, slowYaml: string, coordinatorYaml: string, lights: Light[], ids: { fast: string; slow: string; coordinator: string }, endTime: number): string[] => {
  const problems: string[] = []
  const byEntity = new Map(lights.map(l => [l.entityId, l]))
  const fastCalls = readCalls(fastYaml)
  const slowCalls = readCalls(slowYaml)
  const lightEntities = (call: Call) => call.entities.filter(e => byEntity.has(e))
  for (const call of fastCalls) {
    for (const entity of call.entities) {
      const owner = byEntity.get(entity)
      if (!owner || !isFast(owner)) problems.push(`fast lane calls ${entity} (${owner ? getLightIntegration(owner) : 'not a light'})`)
    }
  }
  for (const call of slowCalls) {
    if (call.entities.length > 0 && call.entities.every(e => byEntity.get(e) && isFast(byEntity.get(e)!))) {
      problems.push(`slow lane calls only fast lights: ${call.entities.join(',')}`)
    }
  }
  for (const call of [...fastCalls, ...slowCalls]) {
    const integrations = new Set(lightEntities(call).map(e => getLightIntegration(byEntity.get(e)!)))
    if (call.entities.length > 1 && integrations.size > 1) problems.push(`group mixes integrations: ${[...integrations].join('+')}`)
  }
  // coordinator: one parallel block with exactly the two lane ids, nothing else started
  const started = [...coordinatorYaml.matchAll(/^ {6}- service: script\.turn_on\n {8}target:\n {10}entity_id: (script\.[a-z0-9_]+)$/gm)].map(m => m[1])
  if (!/^ {2}- parallel:$/m.test(coordinatorYaml)) problems.push('coordinator has no parallel block')
  if (JSON.stringify([...started].sort()) !== JSON.stringify([`script.${ids.fast}`, `script.${ids.slow}`].sort())) problems.push(`coordinator starts ${started.join(',')}`)
  if (countServiceCalls(coordinatorYaml) !== 2) problems.push('coordinator has other service calls')
  // one anchor definition in all three scripts
  const anchor = (yaml: string) => /^ {2}show_start_ts: "(.+)"$/m.exec(yaml)?.[1]
  if (!anchor(fastYaml) || anchor(fastYaml) !== anchor(slowYaml) || anchor(fastYaml) !== anchor(coordinatorYaml)) problems.push('anchor differs between the scripts')
  // each lane opens and closes the show for its own lights
  for (const [lane, yaml, calls] of [['fast', fastYaml, fastCalls], ['slow', slowYaml, slowCalls]] as const) {
    const laneLights = lights.filter(l => (lane === 'fast') === isFast(l))
    if (laneLights.length === 0) continue
    if (!/# Turn off all lights at start/.test(yaml)) problems.push(`${lane} lane has no start turn-off block`)
    if (!/# Turn off all lights at end/.test(yaml)) problems.push(`${lane} lane has no end turn-off block`)
    for (const l of laneLights) {
      const off = (call: Call) => call.entities.includes(l.entityId) && /^(light|switch)\.turn_off$/.test(call.service)
      if (!calls.some(c => c.t < -PHASE / 2 && off(c)) && !/cloud light, first cue within/.test(yaml)) problems.push(`${lane} lane: ${l.entityId} has no start turn-off`)
      if (!calls.some(c => c.t > PHASE / 2 && off(c))) problems.push(`${lane} lane: ${l.entityId} has no end turn-off`)
    }
  }
  // the coordinator and both lanes wait for the same show end time when there is one
  if (endTime > 0) {
    const waits = (yaml: string) => [...yaml.matchAll(/\(([\d.]+) - \(as_timestamp/g)].map(m => Number(m[1]))
    for (const [name, yaml] of [['fast', fastYaml], ['slow', slowYaml], ['coordinator', coordinatorYaml]] as const) {
      if (name !== 'coordinator' && !(name === 'fast' ? lights.some(isFast) : lights.some(l => !isFast(l)))) continue
      if (!waits(yaml).includes(endTime)) problems.push(`${name} does not wait for the end time ${endTime}`)
    }
  }
  // no entity is written by both lanes (two scripts cannot be ordered against each other), whatever the fixture
  const fastEntities = new Set(fastCalls.flatMap(c => c.entities))
  const both = [...new Set(slowCalls.flatMap(c => c.entities))].filter(e => fastEntities.has(e))
  if (both.length > 0) problems.push(`entity written by both lanes: ${both.join(',')}`)
  return problems
}

// ---------- 1. a hand-built rig with every kind of light ----------
const stripA = light(LightType.GoveeStrip, { hasSegments: true, segmentCount: 10 })
const stripB = light(LightType.GoveeStrip, { hasSegments: true, segmentCount: 10 })
const whiteStrip = light(LightType.GoveeStripWhite)
const lanBulb = light(LightType.GoveeBulb, { transportType: 'local_lan', entityId: 'light.h6001_lan_bulb' }) // govee_lan, fast
const lampA = light(LightType.LifxBulb, { supportedEffects: ['pulse', 'colorloop'] })
const lampB = light(LightType.LifxBulb, { supportedEffects: ['pulse', 'colorloop'] })
const cloudBulb = light(LightType.GoveeBulb) // govee_cloud, slow
const plug = light(LightType.GeenioSocket) // relay, slow
const unknown = light(LightType.LifxBulb, { transportType: 'cloud_iot', entityId: 'light.mystery_lamp' }) // 'other', slow
const rigA: Light[] = [stripA, stripB, whiteStrip, lanBulb, lampA, lampB, cloudBulb, plug, unknown]
const DUR_A = 30
const effectsA: Effect[] = [
  color(stripA.id, 0, RED), color(stripB.id, 0, RED), color(lanBulb.id, 0, RED), color(lampA.id, 0, RED), color(lampB.id, 0, RED),
  color(stripA.id, 5, BLUE), color(stripB.id, 5, BLUE), color(whiteStrip.id, 5, BLUE), color(lampA.id, 5, BLUE), color(lampB.id, 5, BLUE),
  color(cloudBulb.id, 6, GREEN), color(unknown.id, 6, GREEN),
  color(stripA.id, 10, GREEN), color(stripB.id, 10.5, GREEN), color(lampA.id, 10.5, GREEN),
  { id: 'pulse-lamp', lightId: lampB.id, startTime: 12, endTime: 16, type: EffectType.Color, parameters: { color: { r: 128, g: 0, b: 255 }, brightness: 70, lifxEffect: 'pulse', lifxMode: 'ping', lifxPeriod: 1, pulseLock: true } as Effect['parameters'] },
  { id: 'plug-on', lightId: plug.id, startTime: 14, endTime: 16, type: EffectType.OnOff, parameters: { state: true } },
  color(stripA.id, 20, RED, {}, 25), // runs past the 30 s duration: the show ends at the duration
  color(lampA.id, 20, RED, {}, 25),
]
const a = twoLane(rigA, effectsA, DUR_A)
const aSingle = singleGrouped(rigA, effectsA, DUR_A)
const aSingleCalls = readCalls(aSingle)
const aFast = readCalls(a.fastScript)
const aSlow = readCalls(a.slowScript)

check('A: ids are the song id, <id>_fast and <id>_slow', a.scriptIds.coordinator === `${PREFIX}lane_fixture` && a.scriptIds.fast === `${PREFIX}lane_fixture_fast` && a.scriptIds.slow === `${PREFIX}lane_fixture_slow`, JSON.stringify(a.scriptIds))
check('A: the suffix constants are documented values', TWO_LANE_SUFFIX.fast === '_fast' && TWO_LANE_SUFFIX.slow === '_slow')
check('A: the automation starts the coordinator by the song script id', new RegExp(`entity_id: script\\.${a.scriptIds.coordinator}$`, 'm').test(a.automation)
  && a.automation === generator.generateAutomationOnly(CONFIG.scriptName, CONFIG.mqttTopic))
check('A: strips and the LAN bulb are in the fast lane list; lamps, cloud, relay and unknown in the slow list',
  JSON.stringify(a.lanes.fast) === JSON.stringify([stripA.id, stripB.id, whiteStrip.id, lanBulb.id])
  && JSON.stringify(a.lanes.slow) === JSON.stringify([lampA.id, lampB.id, cloudBulb.id, plug.id, unknown.id]), JSON.stringify(a.lanes))
const endA = DUR_A
check('A: a correct export has no lane problems', laneProblems(a.fastScript, a.slowScript, a.coordinatorScript, rigA, a.scriptIds, endA).length === 0,
  laneProblems(a.fastScript, a.slowScript, a.coordinatorScript, rigA, a.scriptIds, endA).join('; '))
check('A: every fast-lane call targets only fast lights', aFast.every(c => c.entities.every(e => [stripA, stripB, whiteStrip, lanBulb].some(l => l.entityId === e))))
check('A: no fast light is called from the slow lane', aSlow.every(c => c.entities.every(e => ![stripA, stripB, whiteStrip, lanBulb].some(l => l.entityId === e))))
check('A: the LIFX lamps, cloud bulb, plug and unknown lamp are called only in the slow lane',
  [lampA, lampB, cloudBulb, plug, unknown].every(l => aSlow.some(c => c.entities.includes(l.entityId)) && !aFast.some(c => c.entities.includes(l.entityId))))
check('A: the first cue at 0 s is grouped within a lane (strips + LAN bulb in one call, lamps in another)',
  aFast.some(c => c.t === 0 && c.entities.length === 3) && aSlow.some(c => c.t === 0 && c.entities.length === 2),
  JSON.stringify([aFast.filter(c => c.t === 0), aSlow.filter(c => c.t === 0)]))
check('A: the union of both lanes is exactly the grouped single-script call set with identical absolute times',
  sameCallSet([...aFast, ...aSlow], aSingleCalls))
check('A: the union has the single script call count (plus nothing hidden)', aFast.length + aSlow.length === aSingleCalls.length, `${aFast.length}+${aSlow.length} vs ${aSingleCalls.length}`)
check('A: the cue past the duration is cut at the show end in both lanes (waits for 30)', /\(30(\.0+)? - \(as_timestamp/.test(a.fastScript) && /\(30(\.0+)? - \(as_timestamp/.test(a.slowScript) && /\(30(\.0+)? - \(as_timestamp/.test(a.coordinatorScript))
check('A: the coordinator keeps the song script alias and each lane has its own alias',
  /^alias: "Lane Fixture Light Show"$/m.test(a.coordinatorScript) && /^alias: "Lane Fixture Light Show \(Fast lane\)"$/m.test(a.fastScript) && /^alias: "Lane Fixture Light Show \(Slow lane\)"$/m.test(a.slowScript))
check('A: all three scripts are mode restart with the anchored show_start_ts variable',
  [a.coordinatorScript, a.fastScript, a.slowScript].every(s => /^mode: restart$/m.test(s) && /^variables:\n {2}show_start_ts: "\{\{ as_timestamp\(now\(\)\) \}\}"$/m.test(s)))
check('A: the output is deterministic', JSON.stringify(a) === JSON.stringify(twoLane(rigA, effectsA, DUR_A)))
check('A: the generator did not warn', generator.getWarnings().length === 0)

// the estimate is the generated YAML
{
  const counts = countLaneCalls(a)
  const est = estimateLaneCalls(effectsA, rigA, DUR_A)
  check('A: estimateLaneCalls equals the generated counts per script', est.fast === counts.fast && est.slow === counts.slow && est.coordinator === counts.coordinator && est.total === counts.total, JSON.stringify([est, counts]))
  check('A: fast and slow counts are the `- service:` entries of each lane', counts.fast === countServiceCalls(a.fastScript) && counts.slow === countServiceCalls(a.slowScript) && counts.coordinator === 2)
  check('A: total = fast + slow + coordinator', counts.total === counts.fast + counts.slow + counts.coordinator)
  check('A: the total is the grouped single count plus the two coordinator calls', counts.total === estimateServiceCalls(effectsA, rigA, DUR_A, undefined, undefined, true) + 2,
    `${counts.total} vs ${estimateServiceCalls(effectsA, rigA, DUR_A, undefined, undefined, true)} + 2`)
}

// ---------- mutations on the hand-built rig ----------
{
  const ids = a.scriptIds
  const ok = (fast: string, slow: string, coordinator: string) => laneProblems(fast, slow, coordinator, rigA, ids, endA)
  // the mutation the task names: a LIFX call moved into the fast lane
  const lifxStep = `  - service: light.turn_on\n    target:\n      entity_id: ${lampA.entityId}\n    data:\n      brightness: 204\n      transition: 0\n`
  const fastWithLifx = a.fastScript.replace(/^( {2}# Fast lane:.*\n)/m, `$1${lifxStep}`)
  check('mutation: the mutated fast lane is different', fastWithLifx !== a.fastScript)
  check('mutation: a LIFX call moved into the fast lane is caught', ok(fastWithLifx, a.slowScript, a.coordinatorScript).some(p => /fast lane calls light\.fx_\d+ \(lifx\)/.test(p)),
    ok(fastWithLifx, a.slowScript, a.coordinatorScript).join('; '))
  // a LIFX lamp grouped with a strip in the fast lane
  const mixedGroup = a.fastScript.replace(/(entity_id:\n {8}- [^\n]+\n)/, `$1        - ${lampB.entityId}\n`)
  check('mutation: a LIFX lamp added to a strip group is caught', mixedGroup !== a.fastScript && ok(mixedGroup, a.slowScript, a.coordinatorScript).some(p => /mixes integrations/.test(p)))
  // a strip call moved into the slow lane
  const stripStep = `  - service: light.turn_on\n    target:\n      entity_id: ${stripA.entityId}\n    data:\n      brightness: 204\n      transition: 0\n`
  const slowWithStrip = a.slowScript.replace(/^( {2}# Slow lane:.*\n)/m, `$1${stripStep}`)
  check('mutation: a strip call moved into the slow lane is caught', slowWithStrip !== a.slowScript && ok(a.fastScript, slowWithStrip, a.coordinatorScript).some(p => /slow lane calls only fast lights/.test(p)))
  // coordinator pointing at the wrong lane id / starting a lane twice / losing the parallel block
  check('mutation: a wrong coordinator target is caught', ok(a.fastScript, a.slowScript, a.coordinatorScript.replace(`script.${ids.slow}`, `script.${ids.slow}x`)).some(p => /coordinator starts/.test(p)))
  check('mutation: a coordinator without the parallel block is caught', ok(a.fastScript, a.slowScript, a.coordinatorScript.replace('- parallel:', '- sequence:')).some(p => /no parallel block/.test(p)))
  check('mutation: a coordinator that starts the fast lane twice is caught', ok(a.fastScript, a.slowScript, a.coordinatorScript.replace(`script.${ids.slow}`, `script.${ids.fast}`)).some(p => /coordinator starts/.test(p)))
  // anchors that differ
  check('mutation: a different anchor in one lane is caught', ok(a.fastScript, a.slowScript.replace('{{ as_timestamp(now()) }}', '{{ now().timestamp() }}'), a.coordinatorScript).some(p => /anchor differs/.test(p)))
  // a lane that loses its end-of-show turn-off block
  check('mutation: a lane without its end turn-off is caught', ok(a.fastScript.replace('# Turn off all lights at end', '# done'), a.slowScript, a.coordinatorScript).some(p => /end turn-off/.test(p)))
  // a lane dropping one call changes the union
  const dropped = a.slowScript.replace(/^ {2}- service: light\.turn_on\n {4}target:\n {6}entity_id: [^\n]+\n(?: {4}data:\n(?: {6}[^\n]+\n)+)?/m, '')
  check('mutation: dropping a call from a lane changes the union (caught by the equivalence check)', dropped !== a.slowScript && !sameCallSet([...aFast, ...readCalls(dropped)], aSingleCalls))
}

// ---------- 2. the write guard accepts the three scripts (ids, structure, closure) ----------
{
  /** The scripts are plain YAML of known shape; read them into the config object Home Assistant would store. */
  const toConfig = (yaml: string): Record<string, unknown> => {
    const lines = yaml.split('\n')
    const alias = /^alias: "(.*)"$/.exec(lines[0])![1]
    const sequence: Array<Record<string, unknown>> = []
    let i = lines.indexOf('sequence:') + 1
    const readStep = (indent: number): Record<string, unknown> | null => {
      while (i < lines.length && (lines[i].trim() === '' || lines[i].trim().startsWith('#'))) i++
      if (i >= lines.length) return null
      const pad = ' '.repeat(indent)
      if (lines[i] === `${pad}- delay:`) {
        const seconds = /seconds: "?(.*?)"?$/.exec(lines[i + 1])![1]
        i += 2
        return { delay: { seconds: /^[\d.]+$/.test(seconds) ? Number(seconds) : seconds } }
      }
      if (lines[i] === `${pad}- parallel:`) {
        i++
        const parallel: Array<Record<string, unknown>> = []
        while (i < lines.length && lines[i].startsWith(`${pad}    - `)) parallel.push(readCall(indent + 4)!)
        return { parallel }
      }
      return readCall(indent)
    }
    const readCall = (indent: number): Record<string, unknown> | null => {
      const pad = ' '.repeat(indent)
      const service = new RegExp(`^${pad}- service: (.+)$`).exec(lines[i])
      if (!service) return null
      i++
      const step: Record<string, unknown> = { action: service[1] }
      if (lines[i] === `${pad}  target:`) {
        i++
        if (lines[i] === `${pad}    entity_id:`) {
          i++
          const ids: string[] = []
          while (lines[i].startsWith(`${pad}      - `)) { ids.push(lines[i].trim().slice(2)); i++ }
          step.target = { entity_id: ids }
        } else {
          step.target = { entity_id: lines[i].trim().replace('entity_id: ', '') }
          i++
        }
      }
      if (lines[i] === `${pad}  data:`) {
        i++
        const data: Record<string, unknown> = {}
        while (i < lines.length && lines[i].startsWith(`${pad}    `)) {
          const [key, ...rest] = lines[i].trim().split(': ')
          const raw = rest.join(': ')
          data[key] = raw.startsWith('[') ? JSON.parse(raw) : raw.startsWith('"') ? JSON.parse(raw) : Number.isNaN(Number(raw)) ? raw : Number(raw)
          i++
        }
        step.data = data
      }
      return step
    }
    for (let step = readStep(2); step; step = readStep(2)) sequence.push(step)
    return { alias, mode: 'restart', variables: { show_start_ts: '{{ as_timestamp(now()) }}' }, sequence }
  }
  /** One call per entity: the shape the write guard accepts today (its `target.entity_id` must be a single string). */
  const expandLists = (steps: unknown[]): unknown[] => steps.flatMap(step => {
    const s = step as { parallel?: unknown[]; target?: { entity_id?: unknown } }
    if (Array.isArray(s.parallel)) return [{ parallel: expandLists(s.parallel) }]
    if (s.target && Array.isArray(s.target.entity_id)) return s.target.entity_id.map(id => ({ ...s, target: { entity_id: id } }))
    return [step]
  })

  const rawConfigs = { coordinator: toConfig(a.coordinatorScript), fast: toConfig(a.fastScript), slow: toConfig(a.slowScript) }
  const configs = Object.fromEntries(Object.entries(rawConfigs).map(([name, config]) => [name, { ...config, sequence: expandLists(config.sequence as unknown[]) }])) as typeof rawConfigs
  // Not a pass/fail check: the guard (haShowGraph.validateServiceStep) accepts only one entity per call, so a grouped
  // `entity_id` list is refused. This applies to grouped single scripts too; the later deploy generator must expand them.
  const refusedGrouped = Object.entries(rawConfigs).filter(([, config]) => !isShowScriptConfig(config, { allowLegacy: true }).ok).map(([name]) => name)
  console.log(`note: write guard refuses grouped entity_id lists as written: ${refusedGrouped.join(', ') || 'none'} (the checks below use one call per entity)`)
  const stepsOf = (config: Record<string, unknown>) => (config.sequence as unknown[]).length
  check('guard: the YAML reader found steps in all three scripts', stepsOf(configs.coordinator) >= 1 && stepsOf(configs.fast) > 5 && stepsOf(configs.slow) > 5)
  for (const [name, config] of Object.entries(configs)) {
    // the designer's copy-and-paste export uses `service:`; the deploy body uses `action:` (this reader already emits action)
    check(`guard: ${name} script passes the deploy rules (allowLegacy false)`, isShowScriptConfig(config, { allowLegacy: false }).ok, JSON.stringify(isShowScriptConfig(config, { allowLegacy: false })))
    check(`guard: ${name} script passes the stored-config rules (allowLegacy true)`, isShowScriptConfig(config, { allowLegacy: true }).ok)
  }
  const refs = extractChildScriptIds(configs.coordinator.sequence)
  check('guard: the coordinator references exactly the fast and slow ids, none templated', JSON.stringify([...refs.scriptIds].sort()) === JSON.stringify([a.scriptIds.fast, a.scriptIds.slow].sort()) && refs.templatedRefs.length === 0, JSON.stringify(refs))
  check('guard: all three ids are prefix ids and valid script object ids', Object.values(a.scriptIds).every(id => isPrefixId(id, PREFIX)))

  // closure: the song automation points at the coordinator; both lanes are found as its children and allowed
  const discovery = {
    loop: { resolved: false }, off: { configured: false },
    perSongAutomations: [{ configId: 'auto_lane', entityId: 'automation.lane', alias: 'Lane', songKey: 'lane_fixture', scriptIds: [a.scriptIds.coordinator], config: {}, sha256: 'x' }],
    unscannedAutomations: [], nonSongCount: 0, requestsMade: 0, scriptPrefix: PREFIX,
  } as unknown as DiscoveryResult
  const store = new Map<string, Record<string, unknown>>([[a.scriptIds.coordinator, configs.coordinator], [a.scriptIds.fast, configs.fast], [a.scriptIds.slow, configs.slow]])
  const plan = await computeShowPlan('lane_fixture', discovery, {
    readScriptConfig: async id => (store.has(id) ? { status: 200, config: store.get(id) } : { status: 404 }),
    hashCanonical: s => `h${s.length}`,
    scriptPrefix: PREFIX,
  })
  check('guard: the show plan roots at the coordinator and allows both lane scripts as children',
    plan.rootId === a.scriptIds.coordinator && JSON.stringify([...plan.childIds].sort()) === JSON.stringify([a.scriptIds.fast, a.scriptIds.slow].sort())
    && plan.allowedScriptIds.length === 3 && plan.refusedScripts.length === 0 && plan.danglingIds.length === 0 && plan.coordinatorUnitValid, JSON.stringify([plan.rootId, plan.childIds, plan.allowedScriptIds, plan.refusedScripts]))
  // a rollback that must recognise them: a missing lane script is reported as dangling, not silently accepted
  store.delete(a.scriptIds.slow)
  const missing = await computeShowPlan('lane_fixture', discovery, {
    readScriptConfig: async id => (store.has(id) ? { status: 200, config: store.get(id) } : { status: 404 }),
    hashCanonical: s => `h${s.length}`,
    scriptPrefix: PREFIX,
  })
  check('guard: a missing lane script is reported dangling by the plan', JSON.stringify(missing.danglingIds) === JSON.stringify([a.scriptIds.slow]), JSON.stringify(missing.danglingIds))
}

// ---------- 3. edge rigs ----------
{
  // only strips: the slow lane has no light but is still a valid, non-empty script
  const strips = [stripA, stripB]
  const only = twoLane(strips, [color(stripA.id, 0, RED), color(stripB.id, 0, RED)], 10)
  check('edge: strips only -> the slow lane has no light but still has a step', only.lanes.slow.length === 0 && /^ {2}- /m.test(only.slowScript), only.slowScript)
  check('edge: strips only -> union equals single', sameCallSet([...readCalls(only.fastScript), ...readCalls(only.slowScript)], readCalls(singleGrouped(strips, [color(stripA.id, 0, RED), color(stripB.id, 0, RED)], 10))))
  // only lamps: the fast lane is empty but present
  const lamps = [lampA, lampB]
  const lampEffects = [color(lampA.id, 1, RED), color(lampB.id, 1, RED)]
  const lampOnly = twoLane(lamps, lampEffects, 10)
  check('edge: lamps only -> the fast lane has no light but still has a step', lampOnly.lanes.fast.length === 0 && /^ {2}- /m.test(lampOnly.fastScript))
  check('edge: lamps only -> union equals single', sameCallSet([...readCalls(lampOnly.fastScript), ...readCalls(lampOnly.slowScript)], readCalls(singleGrouped(lamps, lampEffects, 10))))
  // no duration known: the show ends at the last cue
  const noDuration = twoLane(strips, [color(stripA.id, 0, RED, {}, 3)], 0)
  // REPLACED: assert all 3 scripts (fast, slow, coordinator) wait for the end time, not >= 2
  check('edge: duration 0 ends both lanes and the coordinator at the last cue', [noDuration.fastScript, noDuration.slowScript, noDuration.coordinatorScript].filter(s => /\(3(\.0+)? - \(as_timestamp/.test(s)).length === 3)

  // a strip with a scene entity and a music-mode select: those calls leave the fast lane (a cloud entity must not stall it)
  const sceneStrip = light(LightType.GoveeStrip, { hasSegments: true, sceneEntityId: 'light.wez_scene_strip', supportedEffects: ['Twinkle'], musicModeEntityId: 'select.fx_music_mode', supportedMusicModes: ['Energic'] })
  const plainStrip = light(LightType.GoveeStrip)
  const sceneRig = [sceneStrip, plainStrip]
  const sceneEffects: Effect[] = [
    color(sceneStrip.id, 0, RED), color(plainStrip.id, 0, RED),
    { id: 'scene-cue', lightId: sceneStrip.id, startTime: 4, endTime: 8, type: EffectType.Color, parameters: { brightness: 80, nativeEffectName: 'Twinkle' } },
    { id: 'music-cue', lightId: sceneStrip.id, startTime: 9, endTime: 12, type: EffectType.Color, parameters: { brightness: 80, goveeMusicMode: 'Energic' } },
  ]
  const sceneOut = twoLane(sceneRig, sceneEffects, 12)
  const sceneFast = readCalls(sceneOut.fastScript)
  const sceneSlow = readCalls(sceneOut.slowScript)
  check('edge: a scene call to the strip\'s scene entity runs in the slow lane', sceneSlow.some(c => c.entities.includes('light.wez_scene_strip')) && !sceneFast.some(c => c.entities.includes('light.wez_scene_strip')),
    JSON.stringify([sceneFast.map(c => c.entities), sceneSlow.map(c => c.entities)]))
  check('edge: the solid colour cues of that strip stay in the fast lane', sceneFast.some(c => c.t === 0 && c.entities.includes(sceneStrip.entityId)))
  check('edge: union equals single with a scene entity and a music mode select', sameCallSet([...sceneFast, ...sceneSlow], readCalls(singleGrouped(sceneRig, sceneEffects, 12))))
  check('edge: the music-mode select is called from the slow lane', sceneSlow.some(c => c.entities.includes('select.fx_music_mode')) && !sceneFast.some(c => c.entities.includes('select.fx_music_mode')))
  // B2: no entity is written by both lanes (strip light.turn_on stays in fast lane; cloud select goes to slow lane)
  const sceneProblems = laneProblems(sceneOut.fastScript, sceneOut.slowScript, sceneOut.coordinatorScript, sceneRig, sceneOut.scriptIds, 12)
  check('B2: scene/music-mode output passes laneProblems (no entity written by both lanes)', sceneProblems.length === 0, sceneProblems.join('; '))
  check('B2: music-mode strip light.turn_on runs in fast lane at t=9 and not in slow lane',
    sceneFast.some(c => c.t === 9 && c.service === 'light.turn_on' && c.entities.includes(sceneStrip.entityId))
    && !sceneSlow.some(c => c.entities.includes(sceneStrip.entityId)),
    JSON.stringify([sceneFast.filter(c => c.t === 9), sceneSlow.filter(c => c.t === 9)]))
  // direct, fixture-independent: no entity is written by both lanes (laneProblems repeats it for every fixture below)
  const sharedBetweenLanes = (o: { fastScript: string; slowScript: string }) => {
    const f = new Set(readCalls(o.fastScript).flatMap(c => c.entities))
    return [...new Set(readCalls(o.slowScript).flatMap(c => c.entities))].filter(e => f.has(e))
  }
  check('lanes: the scene/music rig has no entity in both lanes', sharedBetweenLanes(sceneOut).length === 0, sharedBetweenLanes(sceneOut).join(','))
  const sharedMutation = { fastScript: sceneOut.fastScript, slowScript: sceneOut.slowScript + sceneOut.fastScript.split('\n').filter(l => /^ {8}- light\./.test(l)).slice(0, 1).map(l => `  - service: light.turn_on\n    target:\n      entity_id:\n${l}`).join('\n') }
  check('lanes: mutation (a fast-lane entity also written by the slow lane) is caught by laneProblems', sharedBetweenLanes(sharedMutation).length > 0
    && laneProblems(sceneOut.fastScript, sharedMutation.slowScript, sceneOut.coordinatorScript, sceneRig, sceneOut.scriptIds, 12).some(p => /both lanes/.test(p)))

  // ADR-009: a music-mode / scene call (slow lane) can lag behind a fast-lane cue of the same strip < 2 s later and undo it.
  // The exporter cannot order two scripts, so it WARNS (it does not move cues). It warns only when the gap is under 2 s.
  const raceWarnings = (nextCueAt: number) => {
    const g = new YamlGenerator(PREFIX)
    g.generateTwoLaneScripts(sceneRig, [
      color(sceneStrip.id, 0, RED), color(plainStrip.id, 0, RED),
      { id: 'race-scene', lightId: sceneStrip.id, startTime: 4, endTime: 4.5, type: EffectType.Color, parameters: { brightness: 80, nativeEffectName: 'Twinkle' } },
      color(sceneStrip.id, nextCueAt, BLUE),
    ], CONFIG, 12)
    return g.getWarnings().filter(w => /Two lanes:/.test(w))
  }
  const closeRace = raceWarnings(5)
  check('lane race: a fast cue 1 s after a scene call on the same strip gets a "Two lanes" warning naming the strip, the times and the fix',
    closeRace.length === 1 && closeRace[0].includes(sceneStrip.name) && /4 s/.test(closeRace[0]) && /5 s/.test(closeRace[0]) && /single script/.test(closeRace[0]), closeRace.join(' | '))
  check('lane race: 2 s or more after the scene call there is no warning', raceWarnings(6.5).length === 0)

  // grouping orders different lights by priority, but one light's own steps must keep their order within the same millisecond:
  // a scene cue (slow entity, written first) followed by a colour cue of the same strip at the same instant. The ungrouped
  // script has no regrouping, so it is the reference order for every entity.
  const sameMsEffects: Effect[] = [
    color(sceneStrip.id, 0, RED), color(plainStrip.id, 0, RED),
    { id: 'ms-scene', lightId: sceneStrip.id, startTime: 4, endTime: 4.5, type: EffectType.Color, parameters: { brightness: 80, nativeEffectName: 'Twinkle' } },
    color(sceneStrip.id, 4, BLUE, {}, 1), color(plainStrip.id, 4, BLUE, {}, 1),
  ]
  const ungroupedMs = readCalls(new YamlGenerator(PREFIX).generateScriptOnly(sceneRig, sameMsEffects, { ...CONFIG, groupCalls: false }, 12))
  const groupedMs = readCalls(singleGrouped(sceneRig, sameMsEffects, 12))
  const strips4 = (calls: Call[]) => calls.filter(c => c.t === 4 && c.entities.some(e => e === sceneStrip.entityId || e === 'light.wez_scene_strip')).map(c => `${c.service}:${c.entities.filter(e => e === sceneStrip.entityId || e === 'light.wez_scene_strip').join('+')}`)
  check('grouping: the same strip\'s steps in one millisecond keep their own order (grouped = ungrouped)',
    strips4(ungroupedMs).length >= 2 && JSON.stringify(strips4(groupedMs)) === JSON.stringify(strips4(ungroupedMs)), `${JSON.stringify(strips4(ungroupedMs))} vs ${JSON.stringify(strips4(groupedMs))}`)
  check('grouping: the whole same-millisecond case still keeps the set of calls (grouped = ungrouped per entity)', sameCallSet(ungroupedMs, groupedMs))
  const g2 = new YamlGenerator(PREFIX); g2.generateTwoLaneScripts(sceneRig, sceneEffects, CONFIG, 12)
  check('lane race: the fixture with the music-mode call and the strip turn-on in the same instant is not flagged', g2.getWarnings().filter(w => /Two lanes:/.test(w)).length === 0)

  // I9: actions past duration are cut at endTime in two-lane and grouped single mode
  const cutRig = [stripA, lampA]
  const cutEffects: Effect[] = [
    color(stripA.id, 1, RED, {}, 4),
    // Cue starting past duration=10
    color(stripA.id, 12, BLUE, {}, 15),
    // LIFX continuous effect ending past duration=10
    { id: 'lifx-over', lightId: lampA.id, startTime: 2, endTime: 16, type: EffectType.Color, parameters: { brightness: 90, lifxEffect: 'colorloop', lifxPeriod: 3 } },
  ]
  const cutTwo = twoLane(cutRig, cutEffects, 10)
  const cutFast = readCalls(cutTwo.fastScript)
  const cutSlow = readCalls(cutTwo.slowScript)
  const cutSingle = readCalls(singleGrouped(cutRig, cutEffects, 10))
  const isTimed = (c: { t: number }) => c.t > -500_000 && c.t < 500_000
  check('I9: two-lane cuts cues starting past duration (10s)', cutFast.filter(isTimed).every(c => c.t <= 10) && !cutFast.some(c => c.data.includes('0, 0, 255')), JSON.stringify(cutFast))
  check('I9: two-lane clamps LIFX continuous effect_stop to endTime (10s) and stops it at end',
    cutSlow.filter(isTimed).every(c => c.t <= 10) && cutSlow.some(c => c.service === 'lifx.effect_stop' && c.t === 1_000_010),
    JSON.stringify(cutSlow))
  check('I9: grouped single also cuts actions past duration (10s)', cutSingle.filter(isTimed).every(c => c.t <= 10) && cutSingle.some(c => c.service === 'lifx.effect_stop' && c.t === 1_000_010), JSON.stringify(cutSingle))
  check('I9: two-lane union equals grouped single when actions are cut at duration', sameCallSet([...cutFast, ...cutSlow], cutSingle))

  // a script id that is too long is warned about, not truncated
  const longGenerator = new YamlGenerator(PREFIX)
  const longOut = longGenerator.generateTwoLaneScripts(strips, [color(stripA.id, 0, RED)], { ...CONFIG, scriptName: 'x'.repeat(70) }, 5)
  check('edge: an id over 80 characters is warned about and not truncated', longGenerator.getWarnings().some(w => /longer than 80/.test(w)) && longOut.scriptIds.fast.endsWith('_fast') && longOut.scriptIds.fast.length > 80)
  // an invalid entity id is skipped with a warning, like the other modes
  const bad = new YamlGenerator(PREFIX)
  bad.generateTwoLaneScripts([stripA, { ...stripB, entityId: 'not an entity' }], [color(stripA.id, 0, RED)], CONFIG, 5)
  check('edge: an unusable entity id is skipped with a warning', bad.getWarnings().some(w => /not a valid Home Assistant entity ID/.test(w)))
}

// ---------- 4. a Carol-like planned show with pulse lock on the stand-in rig ----------
const DURATION = 133
const BPM = 152
const beatLen = 60 / BPM
const STEP = 0.05
const timeline: TimelinePoint[] = []
for (let i = 0; i * STEP <= DURATION; i++) {
  const time = Math.round(i * STEP * 1000) / 1000
  const sinceBeat = time % beatLen
  const envelope = Math.exp(-sinceBeat / (beatLen * 0.35))
  const level = time < 30 ? 15 + (time / 30) * 55 : time < 70 ? 70 : time < 100 ? 95 : time < 115 ? 60 : 35
  timeline.push({
    time, beat: sinceBeat < STEP,
    bass: Math.min(100, level * 0.5 + 20 * envelope), mid: Math.min(100, level * 0.8 + 8 * envelope),
    high: Math.min(100, level * 0.4 + 5 * envelope), volume: Math.min(100, level + 4 * envelope),
  })
}
const sections = labelSections(timeline, splitSectionsByPhrase(deriveSections(timeline, DURATION), timeline, BPM, DURATION))
const onsets = Array.from({ length: Math.floor(DURATION / (beatLen / 2)) }, (_, i) => ({ time: Math.round(i * (beatLen / 2) * 1000) / 1000, strength: i % 2 === 0 ? 85 : 55, pitchHz: 0 }))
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
const CAROL: ExportConfig = { mqttTopic: 'fixture/topic', scriptName: 'Carol Lanes', transitionSpeed: 0.3 }
let planId = 0
const plan = (variation: number, pulse: boolean) => {
  planId = 0
  return planShowDetailed({
    lights: rig, timeline, sections, bpm: BPM, duration: DURATION, theme: advent, density: 'sparse', premade: true,
    variation, allowDeviceEffects: false, onsets, newId: () => `plan_${++planId}`,
    pulseLock: pulse ? { ...DEFAULT_PULSE_LOCK_SETTINGS, enabled: true, scope: 'all' } : undefined,
  })
}
const laneReport: string[] = []
for (const [label, withPulse] of [['planned', false], ['planned + pulse lock', true]] as const) {
  for (const variation of [1, 2, 3]) {
    const planned = plan(variation, withPulse)
    const effects = planned.effects
    const tag = `carol ${label} v${variation}`
    const out = twoLane(rig, effects, DURATION, CAROL)
    const single = singleGrouped(rig, effects, DURATION, CAROL)
    const fast = readCalls(out.fastScript)
    const slow = readCalls(out.slowScript)
    const counts = countLaneCalls(out)
    laneReport.push(`${tag}: ${effects.length} cues, fast ${counts.fast}, slow ${counts.slow}, coordinator ${counts.coordinator}, total ${counts.total} (single grouped ${countServiceCalls(single)})`)
    if (withPulse) check(`${tag}: the pulse pass wrote pulses (the fixture exercises lifx.effect_pulse)`, (planned.pulse?.pulsesKept ?? 0) > 0 && slow.some(c => c.service === 'lifx.effect_pulse'), JSON.stringify(planned.pulse?.blocked))
    check(`${tag}: no lane problems`, laneProblems(out.fastScript, out.slowScript, out.coordinatorScript, rig, out.scriptIds, DURATION).length === 0, laneProblems(out.fastScript, out.slowScript, out.coordinatorScript, rig, out.scriptIds, DURATION).join('; '))
    check(`${tag}: union of the lanes equals the grouped single call set at the same times`, sameCallSet([...fast, ...slow], readCalls(single)))
    check(`${tag}: both lanes carry calls`, fast.length > 0 && slow.length > 0)
    check(`${tag}: the fast lane holds no lamp, cloud bulb or plug`, fast.every(c => c.entities.every(e => /^light\.rig_[1-4]$/.test(e))))
    check(`${tag}: no group in either lane mixes integrations`, [...fast, ...slow].filter(c => c.entities.length > 1).every(c => new Set(c.entities.map(e => getLightIntegration(rig.find(l => l.entityId === e)!))).size === 1))
    check(`${tag}: the estimate (per lane and total) equals the generated YAML`, JSON.stringify(estimateLaneCalls(effects, rig, DURATION)) === JSON.stringify(counts), `${JSON.stringify(estimateLaneCalls(effects, rig, DURATION))} vs ${JSON.stringify(counts)}`)
    check(`${tag}: the total is the grouped single count + 2`, counts.total === countServiceCalls(single) + 2, `${counts.total} vs ${countServiceCalls(single)}`)
    check(`${tag}: deterministic`, JSON.stringify(out) === JSON.stringify(twoLane(rig, plan(variation, withPulse).effects, DURATION, CAROL)))
  }
}
// mutation on the Carol show: move one LIFX call into the fast lane
{
  const out = twoLane(rig, plan(1, true).effects, DURATION, CAROL)
  const lamp = rig.find(l => getLightIntegration(l) === 'lifx')!
  const moved = out.fastScript.replace(/^( {2}# Fast lane:.*\n)/m, `$1  - service: light.turn_on\n    target:\n      entity_id: ${lamp.entityId}\n    data:\n      brightness: 204\n      transition: 0\n`)
  check('mutation (Carol): a LIFX call moved into the fast lane is caught', moved !== out.fastScript
    && laneProblems(moved, out.slowScript, out.coordinatorScript, rig, out.scriptIds, DURATION).some(p => /fast lane calls/.test(p))
    && laneProblems(out.fastScript, out.slowScript, out.coordinatorScript, rig, out.scriptIds, DURATION).length === 0)
}

for (const line of laneReport) console.log(line)
console.log(`lane checks: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
