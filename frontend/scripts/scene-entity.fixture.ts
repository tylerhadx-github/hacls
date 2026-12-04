/**
 * Fixtures for the scene-entity export path (a strip with a `sceneEntityId`). Run with `yarn check:sceneentity`.
 * The older `generator.fixture.ts` is left alone on purpose: its hash proves lights without a scene entity export
 * exactly as before. This script covers only the new path:
 * - a scene cue on a strip with a scene entity calls `light.turn_on` with `effect:` on the scene entity;
 * - solid colour cues on the same strip stay on the local entity;
 * - a strip without a scene entity sends scenes to its local entity (unchanged behaviour);
 * - an unusable scene entity id never reaches the YAML; a scene missing from the scene list is warned about;
 * - scene cues closer than the cloud spacing are dropped, other lights are untouched;
 * - the fixture's own hash is printed so a later change to this path is visible.
 * Nothing here touches Home Assistant or the network.
 */
import { createHash } from 'node:crypto'
import { YamlGenerator } from '../src/services/yamlGenerator'
import { countServiceCalls } from '../src/services/showCallEstimate'
import { enforceTransportSpacing } from '../src/services/transportLimiter'
import { EffectType, LightType, type Effect, type ExportConfig, type Light } from '../src/types/models'

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) passed++
  else {
    failed++
    console.error(`FAIL ${name}${detail ? `: ${detail}` : ''}`)
  }
}

const wezScenes = ['', 'Aurora-A', 'Candlelight', 'Christmas-A', 'Sunset', ...Array.from({ length: 120 }, (_, i) => `Scene ${i}`)]
const strip = (n: number, extra: Partial<Light> = {}): Light => ({
  id: `strip-${n}`, name: `Strip ${n}`, entityId: `light.h6176_${n}`, type: LightType.GoveeStrip,
  position: { x: 40 + n * 30, y: 60 }, hasSegments: true, segmentCount: 10, supportedEffects: ['Twinkle', 'Candlelight'], ...extra,
})
const withScene = strip(1, { sceneEntityId: 'light.roof_strip_lights', sceneEffects: wezScenes })
const local = strip(2)
const lights: Light[] = [withScene, local]

let n = 0
const color = (lightId: string, start: number, end: number, rgb: { r: number; g: number; b: number }): Effect => ({
  id: `e${++n}`, lightId, startTime: start, endTime: end, type: EffectType.Color, parameters: { color: rgb, brightness: 80 },
})
const scene = (lightId: string, start: number, end: number, name: string): Effect => ({
  id: `e${++n}`, lightId, startTime: start, endTime: end, type: EffectType.Color,
  parameters: { color: { r: 138, g: 43, b: 226 }, brightness: 55, nativeEffectName: name },
})
const PURPLE = { r: 138, g: 43, b: 226 }
const GOLD = { r: 255, g: 215, b: 0 }
const effects: Effect[] = [
  color('strip-1', 1, 10, PURPLE),
  scene('strip-1', 10, 20, 'Candlelight'),
  color('strip-1', 20, 30, GOLD),
  color('strip-2', 1, 10, GOLD),
  scene('strip-2', 10, 20, 'Twinkle'),
  color('strip-2', 20, 30, PURPLE),
]
const config: ExportConfig = { mqttTopic: 'fixture/scene', scriptName: 'Scene Fixture', transitionSpeed: 0.3 }

/** Each `- service:` block of a generated script as { service, entity, data lines }. */
const calls = (yaml: string) => yaml.split(/^\s*- service: /m).slice(1).map(block => {
  const lines = block.split('\n')
  return { service: lines[0].trim(), entity: /entity_id: (\S+)/.exec(block)?.[1] ?? '', text: block }
})

const generator = new YamlGenerator()
const yaml = generator.generateScriptOnly(lights, effects, config, 40)
const all = calls(yaml)
const sceneCalls = all.filter(c => /effect: /.test(c.text))
check('exactly the two scene cues produce an effect call', sceneCalls.length === 2, `${sceneCalls.length}`)
const toSceneEntity = sceneCalls.find(c => c.entity === 'light.roof_strip_lights')
check('the scene cue on the scene-entity strip goes to the scene entity (light.turn_on, effect Candlelight)',
  !!toSceneEntity && toSceneEntity.service === 'light.turn_on' && /effect: "?Candlelight"?/.test(toSceneEntity.text), toSceneEntity?.text)
check('the scene cue on the strip without a scene entity stays on its local entity', sceneCalls.some(c => c.entity === 'light.h6176_2' && /Twinkle/.test(c.text)))
check('the scene entity never receives a colour', !all.some(c => c.entity === 'light.roof_strip_lights' && /rgb_color/.test(c.text)))
check('solid colour cues on the scene-entity strip stay on the local entity', all.filter(c => c.entity === 'light.h6176_1' && /rgb_color/.test(c.text)).length >= 2)
check('the scene call carries the cue brightness', !!toSceneEntity && /brightness: 140/.test(toSceneEntity.text), toSceneEntity?.text)
check('the scene is not sent to the local entity of the scene-entity strip', !all.some(c => c.entity === 'light.h6176_1' && /effect: /.test(c.text)))
check('no warnings for a scene that is in the scene entity list', generator.getWarnings().length === 0, generator.getWarnings().join(' | '))
console.log(`scene entity export: ${countServiceCalls(yaml)} service calls`)

// without any scene entity the same cues export exactly as they did before (scene on the local entity)
const plainYaml = new YamlGenerator().generateScriptOnly([strip(1), local], effects, config, 40)
check('a strip without sceneEntityId sends its scene to the local entity', calls(plainYaml).filter(c => /effect: /.test(c.text)).every(c => /^light\.h6176_[12]$/.test(c.entity)))
check('the scene entity adds no call: same number of service calls with and without it', countServiceCalls(plainYaml) === countServiceCalls(yaml), `${countServiceCalls(plainYaml)} vs ${countServiceCalls(yaml)}`)

// a scene missing from the scene entity list is exported, with a warning naming the light and the entity
{
  const g = new YamlGenerator()
  g.generateScriptOnly(lights, [scene('strip-1', 5, 15, 'Not In The List')], config, 30)
  check('a scene missing from the scene entity list gets a warning', g.getWarnings().some(w => w.includes('Not In The List') && w.includes('light.roof_strip_lights')), g.getWarnings().join(' | '))
  const matching = new YamlGenerator()
  matching.generateScriptOnly(lights, [scene('strip-1', 5, 15, 'candlelight')], config, 30)
  check('scene names are matched case-insensitively', matching.getWarnings().length === 0, matching.getWarnings().join(' | '))
}

// an unusable scene entity id never reaches the YAML
for (const bad of ['light.x\n  entity_id: light.evil', 'switch.roof', 'light.roof strip', 'light.Roof', 'light.roof_strip_lights_segment_004']) {
  const g = new YamlGenerator()
  const text = g.generateScriptOnly([{ ...withScene, sceneEntityId: bad }], [scene('strip-1', 5, 15, 'Candlelight')], config, 30)
  check(`unusable scene entity ${JSON.stringify(bad)} is not exported`, !text.includes('evil') && !text.includes('roof_strip') && !text.includes('switch.roof') && calls(text).some(c => c.entity === 'light.h6176_1'))
  check(`unusable scene entity ${JSON.stringify(bad)} warns and uses the local entity`, g.getWarnings().some(w => w.includes('not a valid light entity ID')), g.getWarnings().join(' | '))
}

// cloud spacing for scene cues on a scene-entity strip; other lights untouched
{
  const crowded: Effect[] = [
    scene('strip-1', 10, 11, 'Candlelight'),
    scene('strip-1', 11.5, 13, 'Sunset'), // 1.5 s after the last scene: dropped (cloud spacing is 2 s)
    scene('strip-1', 12.0, 14, 'Aurora-A'), // 2.0 s after the first: kept
    color('strip-1', 12.2, 13, GOLD), // a local colour cue is not a cloud call: kept
    scene('strip-2', 10, 11, 'Twinkle'),
    scene('strip-2', 10.5, 12, 'Candlelight'), // local strip, local scene: not limited
  ]
  const kept = enforceTransportSpacing(crowded, lights)
  const sceneStarts = kept.filter(e => e.lightId === 'strip-1' && e.parameters.nativeEffectName).map(e => e.startTime)
  check('a scene cue 1.5 s after the strip\'s last scene is dropped, one 2 s after is kept', JSON.stringify(sceneStarts) === JSON.stringify([10, 12]), JSON.stringify(sceneStarts))
  check('a solid colour cue next to a scene cue is kept', kept.some(e => e.lightId === 'strip-1' && !e.parameters.nativeEffectName))
  check('a strip without a scene entity is not limited', kept.filter(e => e.lightId === 'strip-2').length === 2)
  const same = enforceTransportSpacing(effects, [strip(1), local])
  check('with no scene entity the limiter changes nothing for local strips', same.length === effects.length)
}

const sha = createHash('sha256').update(yaml.replace(/^# Generated: .*$/m, '# Generated: <time>'), 'utf8').digest('hex')
console.log(`scene entity script sha256=${sha}`)
console.log(`scene entity checks: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
