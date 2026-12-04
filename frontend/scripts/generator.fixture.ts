/**
 * Headless fingerprint of the YAML generators for a fixed in-memory show (12 lights, deterministic
 * effects). Run with `yarn check:generator`. It uses the shared `yamlGenerator` instance, so it shows what
 * the app produces with the committed installation settings. Used to prove a change to the generators
 * leaves their default output byte-identical: run it before and after and compare the hashes.
 *
 * The one volatile line (`# Generated: <ISO time>`) is blanked before hashing. Nothing here touches
 * Home Assistant or the network.
 */
import { createHash } from 'node:crypto'
import { yamlGenerator } from '../src/services/yamlGenerator'
import { countServiceCalls } from '../src/services/showCallEstimate'
import {
  EffectType, EffectTheme, GlobalEffectType, LightType, SegmentPattern,
  type Effect, type ExportConfig, type GlobalEffect, type Light,
} from '../src/types/models'

// Small deterministic generator, so the fixture never changes between runs.
let seed = 20261202
const rnd = () => {
  seed = (seed * 1664525 + 1013904223) >>> 0
  return seed / 0x100000000
}
const pick = <T,>(items: readonly T[]): T => items[Math.floor(rnd() * items.length)]

const TYPES = [
  LightType.LifxBulb, LightType.GoveeStrip, LightType.GoveeStripWhite, LightType.GoveeBulb, LightType.GeenioSocket,
]
const lights: Light[] = Array.from({ length: 12 }, (_, i) => {
  const type = TYPES[i % TYPES.length]
  const strip = type === LightType.GoveeStrip || type === LightType.GoveeStripWhite
  return {
    id: `light-${i + 1}`,
    name: `Fixture Light ${i + 1}`,
    entityId: `${type === LightType.GeenioSocket ? 'switch' : 'light'}.fixture_${i + 1}`,
    type,
    position: { x: 40 + i * 30, y: 60 + (i % 4) * 40 },
    hasSegments: strip,
    segmentCount: strip ? 10 : undefined,
    supportedEffects: type === LightType.LifxBulb ? ['pulse', 'colorloop', 'morph', 'flame'] : undefined,
  }
})

const EFFECT_TYPES = [
  EffectType.Color, EffectType.Brightness, EffectType.OnOff, EffectType.Strobe, EffectType.Rainbow,
  EffectType.Colorloop, EffectType.Pulse,
]
const effects: Effect[] = []
for (let n = 0; n < 160; n++) {
  const light = lights[Math.floor(rnd() * lights.length)]
  const startTime = Math.round(rnd() * 170 * 10) / 10
  const type = pick(EFFECT_TYPES)
  effects.push({
    id: `effect-${n}`,
    lightId: light.id,
    startTime,
    endTime: startTime + 0.5 + Math.round(rnd() * 40) / 10,
    type,
    parameters: {
      color: { r: Math.floor(rnd() * 256), g: Math.floor(rnd() * 256), b: Math.floor(rnd() * 256) },
      brightness: 20 + Math.floor(rnd() * 80),
      state: rnd() > 0.3,
      speed: 1 + Math.floor(rnd() * 9),
      segmentPattern: light.hasSegments ? pick([SegmentPattern.None, SegmentPattern.Scroll, SegmentPattern.Wave]) : undefined,
      segmentSpeed: 1 + Math.floor(rnd() * 9),
      effectTheme: light.type === LightType.LifxBulb ? pick([EffectTheme.None, EffectTheme.Rainbow]) : undefined,
      effectSpeed: 1 + Math.floor(rnd() * 9),
      pulseSpeed: 2,
      pulseIntensity: 60,
      pulseType: 'brightness',
    },
  })
}
const globalEffects: GlobalEffect[] = [{
  id: 'global-1',
  startTime: 20,
  endTime: 30,
  globalEffectType: GlobalEffectType.TopDown,
  affectsAllLights: true,
  spatialParameters: { speed: 5, fadeType: 'fade', color: { r: 255, g: 0, b: 0 }, brightness: 80 },
}]

const config: ExportConfig = { mqttTopic: 'fixture/topic', scriptName: 'Fixture Show', transitionSpeed: 0.3 }
const duration = 180
const canvas = { width: 800, height: 400 }

const volatile = (text: string) => text.replace(/^# Generated: .*$/m, '# Generated: <time>')

const per = yamlGenerator.generatePerLightScripts(lights, effects, config, duration, globalEffects, canvas)
const parts: Record<string, string> = {
  generateAutomation: volatile(yamlGenerator.generateAutomation(lights, effects, config, duration, globalEffects, canvas)),
  generateScriptOnly: yamlGenerator.generateScriptOnly(lights, effects, config, duration, globalEffects, canvas),
  generateAutomationOnly: yamlGenerator.generateAutomationOnly(config.scriptName, config.mqttTopic),
  coordinatorScript: per.coordinatorScript,
  perLightAutomation: per.automation,
  lightScripts: per.lightScripts.map(s => `${s.lightId}|${s.entityId}\n${s.script}`).join('\n---\n'),
  scriptIds: [
    yamlGenerator.generateScriptId('Fixture Show'),
    yamlGenerator.generateScriptId('Fixture Show', 'Fixture Light 1'),
    yamlGenerator.generateCoordinatorScriptId('Fixture Show'),
    yamlGenerator.formatScriptForFile('alias: x\nsequence: []', 'sample_id'),
  ].join('\n'),
}

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
const all = Object.keys(parts).map(k => `## ${k}\n${parts[k]}`).join('\n')
const calls: Record<string, number> = {
  generateScriptOnly: countServiceCalls(parts.generateScriptOnly),
  generateAutomation: countServiceCalls(parts.generateAutomation),
  coordinatorScript: countServiceCalls(parts.coordinatorScript),
  lightScriptsTotal: per.lightScripts.reduce((n, s) => n + countServiceCalls(s.script), 0),
}

for (const k of Object.keys(parts)) console.log(`${k.padEnd(24)} ${sha(parts[k]).slice(0, 16)}  ${parts[k].length} chars`)
console.log(`service calls: ${JSON.stringify(calls)}`)
console.log(`light scripts: ${per.lightScripts.length}`)
console.log(`TOTAL sha256=${sha(all)} bytes=${Buffer.byteLength(all, 'utf8')}`)
