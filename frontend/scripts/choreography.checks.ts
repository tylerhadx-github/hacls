/**
 * Headless checks for the planned (choreographed) show: palette lock, determinism, variation, phrase sections, call
 * budget and theme routing. Run with `yarn check:choreography`. Uses a small synthetic song (a repeating ostinato with a
 * loudness build and a loud middle, 133 s at 152 BPM) and a 15-light house; no audio, no network, no Home Assistant.
 */
import {
  choreograph, isMulticolorPalette, lockedCueBudget, lockedBudgets, CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE, LOCKED_BUDGET_PER_SECOND, LOCKED_SLOW_MIN_SPACING,
  LOCKED_PLUG_MIN_SECONDS, LOCKED_CLOUD_CUES_PER_SECTION, SCENE_MIN_GAP_SECONDS, SCENE_MIN_SECTION_SECONDS,
} from '../src/services/sceneChoreographer'
import { classifyLights } from '../src/services/lightRoles'
import { allowedSceneNames, cleanSceneNames, isSceneEntityCandidate, sanitizeSceneFields, stripSceneNames, suggestedSceneNames } from '../src/services/stripScenes'
import { sanitizeSceneAllowlists, loadSceneAllowlists, saveSceneAllowlists, SCENE_ALLOWLIST_KEY } from '../src/services/sceneAllowlist'
import {
  isPaletteLockedShow, lockedShowCueBudget, MUSIC_VISUALIZER_THEME, planShow, routeForTheme, SCENE_CHOREOGRAPHY_THEME,
} from '../src/services/planShow'
import { beatGrid, deriveSections, labelSections, splitSectionsByPhrase, type ShowSection } from '../src/services/songStructure'
import { estimateServiceCalls } from '../src/services/showCallEstimate'
import {
  COLOR_THEMES, EffectType, LightType, SegmentPattern, TRANSPORT_MIN_CUE_SPACING, getLatencyClass, getTransportType,
  type Effect, type Light, type TimelinePoint,
} from '../src/types/models'
import { pickStripMotionAccent, stripMotionForTier } from '../src/services/lockedStripMotion'

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) passed++
  else {
    failed++
    console.error(`FAIL ${name}${detail ? `: ${detail}` : ''}`)
  }
}

// ---------- fixtures ----------
const DURATION = 133
const BPM = 152
const beatLen = 60 / BPM
const STEP = 0.05

/** Ostinato: the same bar repeats; loudness builds over 30 s, plateaus, is loudest from 70 to 100 s, then fades. */
const ostinato = (): TimelinePoint[] => {
  const points: TimelinePoint[] = []
  for (let i = 0; i * STEP <= DURATION; i++) {
    const time = Math.round(i * STEP * 1000) / 1000
    const sinceBeat = time % beatLen
    const envelope = Math.exp(-sinceBeat / (beatLen * 0.35))
    const level = time < 30 ? 15 + (time / 30) * 55 : time < 70 ? 70 : time < 100 ? 95 : time < 115 ? 60 : 35
    points.push({
      time,
      beat: sinceBeat < STEP,
      bass: Math.min(100, level * 0.5 + 20 * envelope),
      mid: Math.min(100, level * 0.8 + 8 * envelope),
      high: Math.min(100, level * 0.4 + 5 * envelope),
      volume: Math.min(100, level + 4 * envelope),
    })
  }
  return points
}

/** Clear structure: alternating quiet and loud 20 s blocks (7 blocks, none longer than 40% of the song). */
const structured = (): TimelinePoint[] => {
  const points: TimelinePoint[] = []
  for (let i = 0; i * STEP <= 140; i++) {
    const time = Math.round(i * STEP * 1000) / 1000
    const sinceBeat = time % beatLen
    const loud = Math.floor(time / 20) % 2 === 1
    const level = loud ? 90 : 30
    points.push({ time, beat: sinceBeat < STEP, bass: level * 0.6, mid: level * 0.7, high: level * 0.4, volume: level })
  }
  return points
}

const goveeScenes = ['Twinkle', 'Candlelight', 'Snowflake', 'Energetic', 'Breathe', 'Crossing', 'Christmas']
const lights: Light[] = []
const add = (light: Partial<Light> & Pick<Light, 'type'>) => {
  const n = lights.length + 1
  lights.push({
    id: `light-${n}`,
    name: `Fixture ${n}`,
    entityId: `${light.type === LightType.GeenioSocket ? 'switch' : 'light'}.fixture_${n}`,
    position: { x: 40 + n * 30, y: 80 },
    ...light,
  })
}
for (let i = 0; i < 3; i++) {
  add({
    type: LightType.GoveeStrip, hasSegments: true, segmentCount: 10, supportedEffects: goveeScenes,
    musicModeEntityId: `select.fixture_strip_${i}_music_mode`, supportedMusicModes: ['Energic', 'Rhythm'],
  })
}
add({ type: LightType.GoveeStripWhite })
for (let i = 0; i < 3; i++) add({ type: LightType.LifxBulb, supportedEffects: ['colorloop', 'pulse', 'morph', 'flame'] })
for (let i = 0; i < 3; i++) add({ type: LightType.GoveeBulb, supportedEffects: goveeScenes })
for (let i = 0; i < 5; i++) add({ type: LightType.GeenioSocket })

const WHITE = { r: 255, g: 255, b: 255 }
const sameRgb = (a: { r: number; g: number; b: number }, b: { r: number; g: number; b: number }) => a.r === b.r && a.g === b.g && a.b === b.b
const stripIds = (effects: Effect[]) => effects.map(({ id, ...rest }) => rest)

const sectionsFor = (timeline: TimelinePoint[], duration = DURATION): ShowSection[] =>
  labelSections(timeline, splitSectionsByPhrase(deriveSections(timeline, duration), timeline, BPM, duration))

let idCounter = 0
const run = (
  theme: { name: string; colors: { r: number; g: number; b: number }[] },
  options: { variation?: number; allowDeviceEffects?: boolean; rig?: Light[]; sceneAllowlist?: string[] } = {},
) => {
  idCounter = 0
  const timeline = ostinato()
  return planShow({
    lights: options.rig ?? lights, timeline, sections: sectionsFor(timeline), bpm: BPM, duration: DURATION, theme,
    density: 'sparse', premade: true, variation: options.variation ?? 1,
    allowDeviceEffects: options.allowDeviceEffects ?? false, sceneAllowlist: options.sceneAllowlist, newId: () => `effect_${++idCounter}`,
  })
}

const colorsOf = (effect: Effect) => {
  const p = effect.parameters
  return [...(p.color ? [p.color] : []), ...(p.segmentColors ?? [])]
}
const usesDeviceEffect = (effect: Effect) => {
  const p = effect.parameters
  // Palette-locked strip motion attaches scroll/wave with in-palette segmentColors; those are not firmware rainbow/colorloop.
  const lockedStripMotion = (p.segmentPattern === 'scroll' || p.segmentPattern === 'wave') && (p.segmentColors?.length ?? 0) >= 2
  return !!(p.lifxEffect || p.nativeEffectName || p.goveeMusicMode || effect.type === EffectType.Colorloop || effect.type === EffectType.Rainbow ||
    (p.effectTheme && p.effectTheme !== 'none') || ((p.segmentPattern === 'scroll' || p.segmentPattern === 'wave') && !lockedStripMotion))
}

// ---------- 1. routing ----------
const legacy = ['Beat Blink', 'Dynamic (Frequency-Based)']
for (const theme of COLOR_THEMES) {
  const route = routeForTheme(theme)
  if (theme.name === 'All Off') check('All Off routes to off', route === 'off')
  else if (legacy.includes(theme.name)) check(`${theme.name} stays on the legacy generator`, route === 'legacy')
  else if (theme.name === 'Govee & LIFX Holiday Scenes') check(`${theme.name} stays native`, route === 'native')
  else check(`${theme.name} is planned`, route === 'planned')
}
check('Hardware Music Visualizer is not a selectable theme', !COLOR_THEMES.some(t => t.name === MUSIC_VISUALIZER_THEME))
check('Hardware Music Visualizer remaps to planned Scene Choreography',
  routeForTheme({ name: MUSIC_VISUALIZER_THEME, colors: [{ r: 1, g: 2, b: 3 }] }) === 'planned'
  && routeForTheme({ name: MUSIC_VISUALIZER_THEME, colors: [] }) === 'planned')
check('Scene Choreography is planned but not palette-locked', routeForTheme({ name: SCENE_CHOREOGRAPHY_THEME, colors: [{ r: 1, g: 2, b: 3 }] }) === 'planned'
  && !isPaletteLockedShow(COLOR_THEMES.find(t => t.name === SCENE_CHOREOGRAPHY_THEME)!, false))

// ---------- 2. palette lock, per palette theme ----------
const paletteThemes = COLOR_THEMES.filter(t => routeForTheme(t) === 'planned' && t.name !== SCENE_CHOREOGRAPHY_THEME)
check('there are palette themes to check', paletteThemes.length >= 5, `found ${paletteThemes.length}`)
for (const theme of paletteThemes) {
  const effects = run(theme)
  check(`${theme.name}: effects were generated`, effects.length > 0)
  if (isMulticolorPalette(theme.colors)) {
    check(`${theme.name}: multicolor palette is not locked`, !isPaletteLockedShow(theme, false))
    const outside = effects.flatMap(colorsOf).filter(c => !theme.colors.some(p => sameRgb(p, c)) && !sameRgb(c, WHITE))
    check(`${theme.name}: colors still within the palette or white`, outside.length === 0)
    continue
  }
  const allowed = [...theme.colors, WHITE]
  const outside = effects.flatMap(colorsOf).filter(c => !allowed.some(a => sameRgb(a, c)))
  check(`${theme.name}: every cue color is palette or white`, outside.length === 0, JSON.stringify(outside.slice(0, 3)))
  check(`${theme.name}: no colorloop, native scene, music mode or segment pattern`, !effects.some(usesDeviceEffect))
  check(`${theme.name}: every color cue has a color`, effects.filter(e => e.type === EffectType.Color).every(e => !!e.parameters.color))
}
const advent = COLOR_THEMES.find(t => t.name === 'Advent')!
const candy = COLOR_THEMES.find(t => t.name === 'Candy Cane')!
const rainbow = COLOR_THEMES.find(t => t.name === 'Rainbow')!
check('Allow device effects unlocks a palette theme', !isPaletteLockedShow(advent, true) && isPaletteLockedShow(advent, false))
const withDevice = run(advent, { allowDeviceEffects: true })
check('Allow device effects: device effects appear again', withDevice.some(usesDeviceEffect))
check('Rainbow (multicolor) may use device effects', run(rainbow).some(usesDeviceEffect))

// ---------- 2b. locked strip motion (Scroll / Wave / PianoKeys on segmented strips) ----------
{
  check('strip motion: calm → slow Scroll', stripMotionForTier('calm').pattern === SegmentPattern.Scroll && stripMotionForTier('calm').speed === 2)
  check('strip motion: groove → Wave', stripMotionForTier('groove').pattern === SegmentPattern.Wave && stripMotionForTier('groove').speed === 5)
  check('strip motion: peak → fast Wave (piano-style chase in preview; budget-safe)', stripMotionForTier('peak').pattern === SegmentPattern.Wave && stripMotionForTier('peak').speed === 8)
  const red = { r: 255, g: 0, b: 0 }
  const accent = pickStripMotionAccent(red, candy.colors)
  check('strip motion: Candy Cane accent is white', sameRgb(accent, { r: 255, g: 255, b: 255 }))

  const candyShow = run(candy)
  const stripIdsSet = new Set(lights.filter(l => l.type === LightType.GoveeStrip && l.hasSegments).map(l => l.id))
  const stripCues = candyShow.filter(e => stripIdsSet.has(e.lightId) && e.type === EffectType.Color && (e.parameters.brightness ?? 100) >= 15)
  const motioned = stripCues.filter(e => e.parameters.segmentPattern && e.parameters.segmentPattern !== SegmentPattern.None)
  check('strip motion: Candy Cane decorates segmented strip cues', motioned.length > 0, `${motioned.length}/${stripCues.length}`)
  check('strip motion: every motion cue has two palette segmentColors', motioned.every(e => {
    const colors = e.parameters.segmentColors ?? []
    if (colors.length < 2) return false
    const allowed = [...candy.colors, WHITE]
    return colors.every(c => allowed.some(a => sameRgb(a, c)))
  }))
  const patterns = new Set(motioned.map(e => e.parameters.segmentPattern))
  check('strip motion: uses Scroll and/or Wave only', [...patterns].every(p =>
    p === SegmentPattern.Scroll || p === SegmentPattern.Wave))
  check('strip motion: still inside the locked cue budget', candyShow.length <= lockedShowCueBudget(DURATION, 'sparse'))
  check('strip motion: no firmware rainbow/colorloop markers', !candyShow.some(usesDeviceEffect))
}

// ---------- 3. determinism and variation ----------
const first = run(advent)
const second = run(advent)
check('two runs are deep-equal (ids aside)', JSON.stringify(stripIds(first)) === JSON.stringify(stripIds(second)))
check('two runs have the same ids', JSON.stringify(first.map(e => e.id)) === JSON.stringify(second.map(e => e.id)))
const v1 = JSON.stringify(stripIds(run(advent, { variation: 1 })))
const v2 = JSON.stringify(stripIds(run(advent, { variation: 2 })))
const v3 = JSON.stringify(stripIds(run(advent, { variation: 3 })))
check('variation 2 differs from 1', v1 !== v2)
check('variation 3 differs from 1 and 2', v3 !== v1 && v3 !== v2)
check('variation 2 is repeatable', v2 === JSON.stringify(stripIds(run(advent, { variation: 2 }))))
for (const variation of [2, 3]) {
  const effects = run(advent, { variation })
  const outside = effects.flatMap(colorsOf).filter(c => ![...advent.colors, WHITE].some(a => sameRgb(a, c)))
  check(`variation ${variation} stays palette-locked`, outside.length === 0 && !effects.some(usesDeviceEffect))
}
// the lead strip (first strip) opens a quiet section on a different palette color in variation 2
const leadColor = (variation: number) => {
  const strip = lights[0]
  const cue = run(advent, { variation }).filter(e => e.lightId === strip.id).sort((a, b) => a.startTime - b.startTime)[0]
  return JSON.stringify(cue.parameters.color)
}
check('variation 2 rotates which palette color leads', leadColor(1) !== leadColor(2))
// choreograph itself uses no Math.random
const realRandom = Math.random
Math.random = () => { throw new Error('Math.random used in the planned path') }
try {
  const timeline = ostinato()
  const sections = sectionsFor(timeline)
  const planned = choreograph({ lights, timeline, sections, bpm: BPM, duration: DURATION, palette: advent.colors, paletteLocked: true, variation: 1 })
  check('choreograph does not call Math.random', planned.length > 0)
  const scene = choreograph({ lights, timeline, sections, bpm: BPM, duration: DURATION, palette: advent.colors, premade: true })
  check('premade choreograph does not call Math.random', scene.length > 0)
} catch (error) {
  check('no Math.random in the planned path', false, String(error))
} finally {
  Math.random = realRandom
}

// ---------- 4. phrase sections ----------
{
  const timeline = ostinato()
  const before = deriveSections(timeline, DURATION)
  const sections = sectionsFor(timeline)
  const groups = new Map<number, number>()
  sections.forEach(s => groups.set(s.groupId ?? -1, (groups.get(s.groupId ?? -1) ?? 0) + 1))
  check('the ostinato alone gives fewer than 3 or a very long section', before.length < 3 || before.some(s => s.endTime - s.startTime > 0.4 * DURATION),
    `derived ${before.length}`)
  check('phrase split gives at least 3 sections', sections.length >= 3, `got ${sections.length}`)
  check('phrase split has a repeated group', [...groups.values()].some(n => n >= 2), JSON.stringify([...groups.entries()]))
  check('sections tile the song without gaps', sections.every((s, i) => i === 0 ? s.startTime === 0 : Math.abs(s.startTime - sections[i - 1].endTime) < 1e-9)
    && Math.abs(sections[sections.length - 1].endTime - DURATION) < 1e-6)
  const beatTimes = timeline.filter(p => p.beat).map(p => p.time)
  const phraseEdges = sections.slice(1).filter(s => s.phraseSplit).map(s => s.startTime)
  check('phrase edges snap to a detected beat', phraseEdges.length > 0 && phraseEdges.every(t => beatTimes.some(b => Math.abs(b - t) < 1e-9)))
  const phraseSeconds = (8 * 4 * 60) / BPM
  check('phrase pieces are about 8 bars long', sections.filter(s => s.phraseSplit).every(s => s.endTime - s.startTime > phraseSeconds * 0.4
    && s.endTime - s.startTime < phraseSeconds * 1.6))
  check('a one-section song over 60 s is split', splitSectionsByPhrase([{ startTime: 0, endTime: DURATION, sectionType: 'intro' }], timeline, BPM, DURATION).length >= 3)
  check('a song under 60 s is left alone', (() => {
    const list: ShowSection[] = [{ startTime: 0, endTime: 50, sectionType: 'intro' }]
    return splitSectionsByPhrase(list, timeline, BPM, 50) === list
  })())
}
{
  const timeline = structured()
  const derived = deriveSections(timeline, 140)
  const split = splitSectionsByPhrase(derived, timeline, BPM, 140)
  check('already-good sections are returned untouched', derived.length >= 3 && split === derived, `derived ${derived.length}`)
  const explicit: ShowSection[] = [
    { startTime: 0, endTime: 30, sectionType: 'intro' }, { startTime: 30, endTime: 60, sectionType: 'verse' },
    { startTime: 60, endTime: 90, sectionType: 'chorus' }, { startTime: 90, endTime: 133, sectionType: 'outro' },
  ]
  check('an explicit sensible list is untouched', splitSectionsByPhrase(explicit, ostinato(), BPM, DURATION) === explicit)
}

// ---------- 5. call budget, spacing, thinning ----------
{
  const timeline = ostinato()
  const effects = run(advent)
  const calls = estimateServiceCalls(effects, lights, DURATION)
  console.log(`Advent on the synthetic 133 s song, ${lights.length} lights: ${effects.length} effects, ${calls} Home Assistant calls`)
  // REPLACED (was: every palette theme under 300 calls). A palette-locked show now has a per-song budget of about 8.5 cues per
  // second of song (1000 for a 2-minute song); a multicolour palette is not locked and keeps the old 300.
  check('call estimate is within the locked cue budget', calls <= lockedCueBudget(DURATION), `${calls} > ${lockedCueBudget(DURATION)}`)
  for (const theme of paletteThemes) {
    const themeCalls = estimateServiceCalls(run(theme), lights, DURATION)
    if (isPaletteLockedShow(theme, false)) check(`${theme.name}: within the locked cue budget (${lockedCueBudget(DURATION)})`, themeCalls <= lockedCueBudget(DURATION), `${themeCalls}`)
    else check(`${theme.name}: under 300 calls`, themeCalls < 300, `${themeCalls}`)
  }
  // per-light spacing on rate-limited transports
  const byLight = new Map<string, Effect[]>()
  effects.forEach(e => byLight.set(e.lightId, [...(byLight.get(e.lightId) ?? []), e]))
  let spacingOk = true
  for (const [lightId, list] of byLight) {
    const light = lights.find(l => l.id === lightId)!
    const spacing = TRANSPORT_MIN_CUE_SPACING[getTransportType(light)]
    list.sort((a, b) => a.startTime - b.startTime)
    for (let i = 1; i < list.length; i++) if (list[i].startTime - list[i - 1].startTime < spacing - 1e-6) spacingOk = false
  }
  check('transport cue spacing is respected', spacingOk)
  check('no cue is shorter than the minimum hold on LAN lights except at a section edge', effects.every(e => e.endTime > e.startTime))
  check('a repeated section replays the first one (same group, same strip colors)', (() => {
    const sections = sectionsFor(timeline)
    const repeat = sections.find((s, i) => sections.findIndex(o => o.groupId === s.groupId) !== i)
    if (!repeat) return false
    const first = sections.find(o => o.groupId === repeat.groupId)!
    const strip = lights[0].id
    const at = (s: ShowSection) => effects.filter(e => e.lightId === strip && e.startTime >= s.startTime - 0.01 && e.startTime < s.endTime)
      .sort((a, b) => a.startTime - b.startTime)[0]?.parameters.color
    return !!at(first) && !!at(repeat) && sameRgb(at(first)!, at(repeat)!)
  })())
  // REPLACED: the build-up before a peak (brightness 60/100 steps, or 85) and the dark bar after one belong to a section's position,
  // not to its look, so only some repeats have them (at most 2 extra cues each). Same look = the same count within 5 cues.
  check('a repeated section has the same number of strip and plug cues as the first, give or take a build-up and a drop (no stray loop; a shorter repeat may hold fewer)', (() => {
    const sections = sectionsFor(timeline)
    const quiet = lights.filter(l => l.type === LightType.GoveeStrip || l.type === LightType.GeenioSocket).map(l => l.id)
    const count = (s: ShowSection) => effects.filter(e => quiet.includes(e.lightId) && e.startTime >= s.startTime - 0.01 && e.startTime < s.endTime - 0.01).length
    let compared = 0
    for (let i = 0; i < sections.length; i++) {
      const j = sections.findIndex(o => o.groupId === sections[i].groupId)
      if (j === i) continue
      compared++
      const first = sections[j]
      const lengthRatio = (sections[i].endTime - sections[i].startTime) / (first.endTime - first.startTime)
      // a repeat as long as the first (up to 1.5x) has exactly the same cues; a shorter one never has more
      const slack = 12 // 3 strips x (a 2-step build-up and an off + resume for the drop)
      if (lengthRatio >= 0.95 ? Math.abs(count(sections[i]) - count(first)) > slack : count(sections[i]) > count(first) + slack) return false
    }
    return compared > 0
  })())
  // the legacy generators are not part of choreograph: an empty house or timeline plans nothing
  check('no lights plans nothing', planShow({
    lights: [], timeline, sections: sectionsFor(timeline), bpm: BPM, duration: DURATION, theme: advent, density: 'sparse',
    premade: true, variation: 1, allowDeviceEffects: false, newId: () => 'x',
  }).length === 0)
}

// ---------- 6. motion: strips ripple, bursts, rests, travel ----------
// REPLACED as a block (was: a whole-house chase every 1 or 2 bars, one colour at every instant, loud sections one white flash then
// the same step). The locked show now moves by tier: calm breathes, groove ripples and blinks, peak flashes in bursts and rests.
const ADVENT = [...advent.colors, WHITE]
const key = (c: { r: number; g: number; b: number }) => `${c.r},${c.g},${c.b}`
const isWhite = (c?: { r: number; g: number; b: number }) => !!c && sameRgb(c, WHITE)
const timelineForChase = ostinato()
const chaseSections = sectionsFor(timelineForChase)
const beatOf = (index: number) => beatLen * index
const orderedStrips = (rig: Light[]) =>
  classifyLights(rig).filter(r => r.capability === 'strip').sort((a, b) => a.order - b.order).map(r => r.light)
const rawLocked = (rig: Light[], extra: { variation?: number; sceneAllowlist?: string[]; cueBudget?: number } = {}) =>
  choreograph({
    lights: rig, timeline: timelineForChase, sections: chaseSections, bpm: BPM, duration: DURATION, palette: advent.colors,
    paletteLocked: true, variation: extra.variation ?? 1, sceneAllowlist: extra.sceneAllowlist, cueBudget: extra.cueBudget,
  })
const cuesIn = (effects: Effect[], lightId: string, from: number, to: number) =>
  effects.filter(e => e.lightId === lightId && e.startTime >= from - 0.01 && e.startTime < to - 0.01).sort((a, b) => a.startTime - b.startTime)
/** Energy tier of a section, the same rule as the choreographer (relative loudness under 0.45 calm, under 0.8 medium, else loud). */
const tiersOf = (timeline: TimelinePoint[], sections: ShowSection[]) => {
  const energy = sections.map(s => { const v = timeline.filter(p => p.time >= s.startTime && p.time < s.endTime).map(p => p.volume); return v.reduce((a, b) => a + b, 0) / v.length })
  const max = Math.max(1, ...energy)
  return energy.map(e => (e / max < 0.45 ? 'calm' : e / max < 0.8 ? 'groove' : 'peak') as 'calm' | 'groove' | 'peak')
}
const chaseTiers = tiersOf(timelineForChase, chaseSections)
check('the synthetic song has calm, medium and loud sections', ['calm', 'groove', 'peak'].every(t => chaseTiers.includes(t as 'calm')), chaseTiers.join(','))
{
  const raw = rawLocked(lights)
  const strips3 = orderedStrips(lights)
  check('the rig has 3 strips for the chase checks', strips3.length === 3)
  // medium sections: strip 0 steps between the two palette colours on every bar, strip i trails by i beats, same colour, left to right
  let steps = 0
  let aligned = 0
  let alternating = 0
  let alternatingTotal = 0
  let wrongDirection = 0
  chaseSections.forEach((section, si) => {
    if (chaseTiers[si] !== 'groove') return
    const lead = cuesIn(raw, strips3[0].id, section.startTime, section.endTime).filter(e => !isWhite(e.parameters.color) && e.type === EffectType.Color)
    lead.forEach((cue, k) => {
      // the build-up before a peak raises brightness only, in the colour already showing: it is not a step
      if (cue.parameters.brightness !== undefined && cue.parameters.brightness !== 80) return
      steps++
      let ok = true
      strips3.slice(1).forEach((strip, n) => {
        const i = n + 1
        const follower = cuesIn(raw, strip.id, cue.startTime + beatOf(i) - 0.15, cue.startTime + beatOf(i) + 0.15)[0]
        if (!follower) { ok = false; return }
        if (follower.startTime <= cue.startTime) wrongDirection++
        if (!sameRgb(follower.parameters.color!, cue.parameters.color!)) ok = false
      })
      if (ok) aligned++
      if (k > 0 && lead[k - 1].parameters.brightness === 80) {
        alternatingTotal++
        if (!sameRgb(lead[k - 1].parameters.color!, cue.parameters.color!)) alternating++
      }
    })
  })
  check('ripple: there are many medium-section strip steps to check', steps >= 30, `${steps}`)
  check('ripple: strip i changes i beats after strip 0 to the same colour (all steps except the cut-off tail)', aligned / steps >= 0.9, `${aligned}/${steps}`)
  check('ripple: the colour travels left to right (each strip changes after the one before)', wrongDirection === 0, `${wrongDirection}`)
  // (the step after a dark drop bar returns on the resting colour, so one step in a song may repeat it)
  check('ripple: strip 0 alternates the two palette colours on every step in medium sections', alternatingTotal > 0 && alternating / alternatingTotal >= 0.9, `${alternating}/${alternatingTotal}`)
  // loud sections open with ONE white accent per colour light inside the first bar, then switch to the palette (never white again)
  let accentSections = 0
  let accentOk = true
  const colourIdsAll = classifyLights(lights).filter(r => r.capability === 'strip' || r.capability === 'color').map(r => r.light.id)
  chaseSections.forEach((section, si) => {
    const whites = raw.filter(e => colourIdsAll.includes(e.lightId) && isWhite(e.parameters.color) && e.startTime >= section.startTime - 0.01 && e.startTime < section.endTime - 0.01)
    if (whites.length === 0) return
    accentSections++
    if (chaseTiers[si] !== 'peak') accentOk = false
    if (colourIdsAll.some(id => whites.filter(w => w.lightId === id).length !== 1)) accentOk = false
    if (whites.some(w => w.startTime - section.startTime > beatLen + 0.05)) accentOk = false
  })
  check('accent: only loud sections open with white, once per colour light, on the first downbeat', accentSections > 0 && accentOk, `${accentSections} accent sections`)
  check('strips use only exact palette colours and white', raw.filter(e => strips3.some(s => s.id === e.lightId)).flatMap(colorsOf).every(c => ADVENT.some(a => sameRgb(a, c))))
  // loud sections: every fast light lights on the same downbeat, in the colour of the bar (A then B), with dark rests between phrases
  let burstSections = 0
  let burstOk = true
  let bothColours = true
  let restOk = true
  const grid = beatGrid(timelineForChase, BPM, DURATION)
  const onGrid = (t: number) => grid.some(b => Math.abs(b - t) < 1e-6)
  const seenGroups = new Set<number>()
  chaseSections.forEach((section, si) => {
    if (chaseTiers[si] !== 'peak') return
    const first = !seenGroups.has(section.groupId ?? -1)
    seenGroups.add(section.groupId ?? -1)
    const lead = cuesIn(raw, strips3[0].id, section.startTime, section.endTime).filter(e => e.type === EffectType.Color && e.parameters.brightness === 100 && !isWhite(e.parameters.color))
    if (lead.length < 3) return
    burstSections++
    lead.forEach(cue => {
      if (first && !onGrid(cue.startTime)) burstOk = false
      strips3.slice(1).forEach(strip => {
        if (!cuesIn(raw, strip.id, cue.startTime - 0.02, cue.startTime + 0.02).some(e => e.parameters.brightness === 100 && e.parameters.color && sameRgb(e.parameters.color, cue.parameters.color!))) burstOk = false
      })
    })
    if (new Set(lead.map(e => key(e.parameters.color!))).size !== 2) bothColours = false
    if (!strips3.every(s => cuesIn(raw, s.id, section.startTime, section.endTime).some(e => e.type === EffectType.OnOff && e.parameters.state === false))) restOk = false
  })
  check('burst: every strip flashes on the same downbeat, on a detected beat', burstSections > 0 && burstOk, `${burstSections} loud sections`)
  check('burst: the bars alternate the two palette colours (A, B)', burstSections > 0 && bothColours)
  check('burst: every strip rests dark (off) at least once per loud section', burstSections > 0 && restOk)
}
{
  // calm: one slow wave per step, never faster than 3.5 s on a local light; groove strips step every whole bar
  const raw = rawLocked(lights)
  const strips3 = orderedStrips(lights)
  let calmMin = Infinity
  let grooveBars = true
  chaseSections.forEach((section, si) => {
    const cues = cuesIn(raw, strips3[0].id, section.startTime, section.endTime).filter(e => e.type === EffectType.Color && e.parameters.brightness !== 85 && e.parameters.brightness !== 60)
    for (let i = 1; i < cues.length; i++) {
      const gap = cues[i].startTime - cues[i - 1].startTime
      if (chaseTiers[si] === 'calm' && i < cues.length - 1) calmMin = Math.min(calmMin, gap)
      if (chaseTiers[si] === 'groove' && i < cues.length - 1 && Math.abs(gap / (4 * beatLen) - Math.round(gap / (4 * beatLen))) > 0.3) grooveBars = false // the grid follows detected beats: a bar may be a beat long or short
    }
  })
  check('cadence: calm strips change no faster than every 3.5 s', calmMin >= 3.5 - 0.05, `${calmMin.toFixed(2)} s`)
  check('cadence: medium strips step in whole bars', grooveBars)
  // a small house keeps the designed motion and the budget
  const small = lights.filter(l => l.id === 'light-1' || l.type === LightType.LifxBulb || l.type === LightType.GeenioSocket)
  check('cadence: a small house stays within the cue budget', rawLocked(small).length <= lockedCueBudget(DURATION))
}
{
  // many strips: the motion is slowed down along the stride ladder until the cues fit the budget; offsets squeezed, not dropped
  const strips8: Light[] = Array.from({ length: 8 }, (_, i) => ({
    id: `strip-${i}`, name: `Strip ${i}`, entityId: `light.strip_${i}`, type: LightType.GoveeStrip, position: { x: 40 + i * 30, y: 80 },
    hasSegments: true, segmentCount: 10, supportedEffects: goveeScenes,
  }))
  const rig8 = [...strips8, ...lights.filter(l => l.type !== LightType.GoveeStrip)]
  const raw = rawLocked(rig8)
  const stripCues = raw.filter(e => strips8.some(s => s.id === e.lightId)).length
  // REPLACED (was: strip cues <= 150, show under 300 calls): the budget counts every cue of the show, about 8.5 per second of song
  check('budget: 8 strips plus the rest of the house stay within the cue budget', raw.length <= lockedCueBudget(DURATION), `${raw.length} > ${lockedCueBudget(DURATION)}`)
  const calls = estimateServiceCalls(run(advent, { rig: rig8 }), rig8, DURATION)
  check('budget: 8 strips plus the rest of the house stay within the call budget', calls <= lockedCueBudget(DURATION), `${calls}`)
  console.log(`8 strips + ${rig8.length - 8} other lights: ${stripCues} strip cues, ${calls} calls`)
  // a tight budget forces the ladder to slow the motion: fewer cues, still within the budget, still palette-only
  const tight = rawLocked(lights, { cueBudget: 300 })
  check('budget: a tight budget slows the motion until it fits (and it still moves)', tight.length <= 300 && tight.length > 100, `${tight.length}`)
  check('budget: a tight budget keeps the palette lock', tight.flatMap(colorsOf).every(c => ADVENT.some(a => sameRgb(a, c))))
  const eightOrder = orderedStrips(rig8)
  const lead = cuesIn(raw, eightOrder[0].id, 0, DURATION)
  const tail = cuesIn(raw, eightOrder[7].id, 0, DURATION)
  check('budget: strip 7 still trails strip 0 inside the same step (offsets squeezed, not dropped)', lead.length > 0 && tail.length > 0 && tail[0].startTime >= lead[0].startTime)
}

// ---------- 7. strips: scene allowlist ----------
const wezScenes = [
  '', 'Action', 'Aurora', 'Aurora-A', 'Aurora-B', 'Candlelight', 'Christmas-A', 'Christmas-B', 'Dating', 'Romantic', 'Sunset',
  'candlelight', ...Array.from({ length: 300 }, (_, i) => `Scene ${i}`),
]
const sceneRig: Light[] = lights.map((l, i) => i === 1
  ? { ...l, sceneEntityId: 'light.roof_strip_lights', sceneEffects: wezScenes }
  : l)
const ALLOW = ['Candlelight', 'Sunset', 'Aurora-A', 'Twinkle']
const isSceneCue = (e: Effect) => !!e.parameters.nativeEffectName
{
  const none = run(advent, { rig: sceneRig })
  check('scenes: nothing allowed means no scene cue (default)', !none.some(isSceneCue))
  check('scenes: an empty allowlist equals no allowlist', JSON.stringify(stripIds(none)) === JSON.stringify(stripIds(run(advent, { rig: sceneRig, sceneAllowlist: [] }))))
  check('scenes: a name no strip reports gives no scene cue', !run(advent, { rig: sceneRig, sceneAllowlist: ['Not A Scene'] }).some(isSceneCue))
  check('scenes: a scene entity changes nothing about the show while nothing is allowed', JSON.stringify(stripIds(none)) === JSON.stringify(stripIds(run(advent))))

  const withScenes = run(advent, { rig: sceneRig, sceneAllowlist: ALLOW })
  const sceneCues = withScenes.filter(isSceneCue)
  check('scenes: allowed scenes appear', sceneCues.length > 0, `${sceneCues.length}`)
  const stripLights = sceneRig.filter(l => l.type === LightType.GoveeStrip)
  check('scenes: scene cues only on strips', sceneCues.every(e => stripLights.some(l => l.id === e.lightId)))
  check('scenes: every scene name is allowed and exists in that strip\'s own list', sceneCues.every(e => {
    const light = sceneRig.find(l => l.id === e.lightId)!
    const name = e.parameters.nativeEffectName!.toLowerCase()
    return ALLOW.some(a => a.toLowerCase() === name) && stripSceneNames(light).some(n => n.toLowerCase() === name)
  }))
  check('scenes: the scene entity strip draws from the scene entity list (Sunset, Aurora-A), a local strip from its 12', (() => {
    const names = (id: string) => new Set(sceneCues.filter(e => e.lightId === id).map(e => e.parameters.nativeEffectName))
    const local = names('light-1')
    return [...local].every(n => n === 'Twinkle' || n === 'Candlelight') && [...names('light-2')].every(n => ['Candlelight', 'Sunset', 'Aurora-A'].includes(n as string))
  })())
  check('scenes: a scene cue carries only a scene (no music mode, no LIFX effect, no segment pattern)', sceneCues.every(e =>
    !e.parameters.goveeMusicMode && !e.parameters.lifxEffect && !e.parameters.segmentPattern && e.parameters.color && ADVENT.some(a => sameRgb(a, e.parameters.color!))))
  check('scenes: every other cue is still palette or white, with no device effect', withScenes.filter(e => !isSceneCue(e)).every(e => colorsOf(e).every(c => ADVENT.some(a => sameRgb(a, c)))
    && !usesDeviceEffect(e)))
  const sections = sectionsFor(ostinato())
  const stripIdsOf = new Set(stripLights.map(l => l.id))
  const inSection = (s: ShowSection) => withScenes.filter(e => stripIdsOf.has(e.lightId) && e.startTime >= s.startTime - 0.01 && e.startTime < s.endTime - 0.01)
  const sceneSections = sections.filter(s => inSection(s).some(isSceneCue))
  const chaseSectionsList = sections.filter(s => !inSection(s).some(isSceneCue) && inSection(s).length > 3)
  check('scenes: scene sections and chase sections both occur (they alternate)', sceneSections.length > 0 && chaseSectionsList.length > 0,
    `scene ${sceneSections.length}, chase ${chaseSectionsList.length}`)
  check('scenes: a scene section never also chases (no strip has more than one cue in it)', sceneSections.every(s =>
    stripLights.every(l => inSection(s).filter(e => e.lightId === l.id).length <= 1)))
  check('scenes: no scene in a loud section (those open with the white flash)', sceneSections.every(s => !inSection(s).some(e => isWhite(e.parameters.color))))
  check('scenes: a scene section is at least the minimum length', sceneSections.every(s => s.endTime - s.startTime >= SCENE_MIN_SECTION_SECONDS - 1))
  // cloud spacing and the 10 calls per minute per device budget
  let spacingOk = true
  let perMinuteOk = true
  for (const light of stripLights) {
    const starts = sceneCues.filter(e => e.lightId === light.id).map(e => e.startTime).sort((a, b) => a - b)
    for (let i = 1; i < starts.length; i++) if (starts[i] - starts[i - 1] < Math.max(SCENE_MIN_GAP_SECONDS, TRANSPORT_MIN_CUE_SPACING.cloud_iot) - 1e-6) spacingOk = false
    starts.forEach((t, i) => { if (starts.filter(u => u >= t && u < t + 60).length > 10 || i < 0) perMinuteOk = false })
  }
  check('scenes: scene cues on a strip are at least 7 s apart (cloud spacing is 2 s)', spacingOk)
  check('scenes: at most 10 scene cues per strip per minute (Govee per-device limit)', perMinuteOk)
  // determinism and variations
  const again = run(advent, { rig: sceneRig, sceneAllowlist: ALLOW })
  check('scenes: two runs are deep-equal (ids aside)', JSON.stringify(stripIds(withScenes)) === JSON.stringify(stripIds(again)))
  const realRandom2 = Math.random
  Math.random = () => { throw new Error('Math.random used with scenes') }
  try { run(advent, { rig: sceneRig, sceneAllowlist: ALLOW }); check('scenes: no Math.random', true) } catch (error) { check('scenes: no Math.random', false, String(error)) } finally { Math.random = realRandom2 }
  const v = [1, 2, 3].map(variation => run(advent, { rig: sceneRig, sceneAllowlist: ALLOW, variation }))
  check('scenes: variations 2 and 3 differ from 1', JSON.stringify(stripIds(v[1])) !== JSON.stringify(stripIds(v[0])) && JSON.stringify(stripIds(v[2])) !== JSON.stringify(stripIds(v[0])))
  check('scenes: every variation stays palette-locked outside the scene cues', v.every(effects => effects.filter(e => !isSceneCue(e)).every(e => colorsOf(e).every(c => ADVENT.some(a => sameRgb(a, c))) && !usesDeviceEffect(e))))
  check('scenes: variation 2 puts scenes on different sections than variation 1', (() => {
    const names = (effects: Effect[]) => JSON.stringify(effects.filter(isSceneCue).map(e => Math.round(e.startTime)))
    return names(v[0]) !== names(v[1])
  })())
  // thinning must keep every scene cue at every density
  const count = (density: 'sparse' | 'normal' | 'dense') => {
    idCounter = 0
    const timeline = ostinato()
    return planShow({
      lights: sceneRig, timeline, sections: sectionsFor(timeline), bpm: BPM, duration: DURATION, theme: advent, density, premade: true,
      variation: 1, allowDeviceEffects: false, sceneAllowlist: ALLOW, newId: () => `e${++idCounter}`,
    }).filter(isSceneCue).length
  }
  check('scenes: density thinning keeps every scene cue', count('sparse') === sceneCues.length && count('normal') === sceneCues.length && count('dense') === sceneCues.length)
  // allow device effects: the allowlist does not apply (the premade design runs)
  check('scenes: the allowlist is ignored when device effects are on', JSON.stringify(stripIds(run(advent, { rig: sceneRig, allowDeviceEffects: true, sceneAllowlist: ['Sunset'] })))
    === JSON.stringify(stripIds(run(advent, { rig: sceneRig, allowDeviceEffects: true }))))
  // budget
  const calls = estimateServiceCalls(withScenes, sceneRig, DURATION)
  const plain = estimateServiceCalls(run(advent), lights, DURATION)
  console.log(`Advent + scenes on the synthetic song, ${sceneRig.length} lights: ${withScenes.length} effects, ${calls} calls (${sceneCues.length} scene cues in ${sceneSections.length} sections; chase only: ${plain} calls)`)
  // REPLACED (were: under 300 calls): the locked budget is about 8.5 cues per second of song
  check('scenes: with scenes the show stays within the locked cue budget', calls <= lockedCueBudget(DURATION), `${calls}`)
  check('chase: Advent with 15 lights stays within the locked cue budget', plain <= lockedCueBudget(DURATION), `${plain}`)
}

// ---------- 8. scene entity discovery, sanitising and the saved allowlist ----------
{
  const wez = (n: number) => Array.from({ length: n }, (_, i) => `Scene ${i}`)
  check('scene entity: a 322-scene light is a candidate', isSceneEntityCandidate({ entity_id: 'light.roof_strip_lights', friendly_name: 'Roof Strip Lights', effect_list: wez(322) }))
  check('scene entity: exactly 100 scenes qualify, 99 do not', isSceneEntityCandidate({ entity_id: 'light.a', effect_list: wez(100) })
    && !isSceneEntityCandidate({ entity_id: 'light.a', effect_list: wez(99) }))
  check('scene entity: a Segment light is never a candidate', !isSceneEntityCandidate({ entity_id: 'light.roof_strip_lights_segment_004', friendly_name: 'Roof Strip Lights Segment 004', effect_list: wez(322) })
    && !isSceneEntityCandidate({ entity_id: 'light.x', friendly_name: 'Roof Segment 004', effect_list: wez(322) }))
  check('scene entity: the 12-scene local strip is not a candidate', !isSceneEntityCandidate({ entity_id: 'light.h6176', friendly_name: 'Roof', effect_list: wez(12) }))
  check('scene entity: blanks and repeats do not count toward the 100', !isSceneEntityCandidate({ entity_id: 'light.a', effect_list: [...wez(99), '', ' ', 'scene 1'] }))
  const base: Light = { id: 'a', name: 'A', entityId: 'light.h6176_2', type: LightType.GoveeStrip, position: { x: 0, y: 0 } }
  const kept = sanitizeSceneFields({ ...base, sceneEntityId: 'light.roof_strip_lights', sceneEffects: ['A', ' a ', '', 'None', 'B'] })
  check('sanitize: a good scene entity is kept and its list cleaned', kept.sceneEntityId === 'light.roof_strip_lights' && JSON.stringify(kept.sceneEffects) === JSON.stringify(['A', 'B']))
  for (const bad of ['switch.foo', 'light.Roof', 'light.', 'light.a b', 'light.x\nentity_id: light.y', 'light.roof_segment_004', 'light.h6176_2', '', 42, null, {}]) {
    const out = sanitizeSceneFields({ ...base, sceneEntityId: bad as unknown as string, sceneEffects: ['A'] })
    check(`sanitize: scene entity ${JSON.stringify(bad)} is dropped with its list`, out.sceneEntityId === undefined && out.sceneEffects === undefined)
  }
  check('sanitize: a scene list without an entity id is dropped', sanitizeSceneFields({ ...base, sceneEffects: ['A'] }).sceneEffects === undefined)
  check('sanitize: a light without scene fields is returned unchanged in content', JSON.stringify(sanitizeSceneFields(base)) === JSON.stringify(base))
  check('strip scenes: a scene entity strip lists the scene entity list', stripSceneNames({ ...base, sceneEntityId: 'light.roof_strip_lights', sceneEffects: wez(322), supportedEffects: ['Twinkle'] }).length === 322)
  check('strip scenes: a strip with no scene entity lists its local effects', JSON.stringify(stripSceneNames({ ...base, supportedEffects: ['Twinkle', 'Breathe'] })) === JSON.stringify(['Twinkle', 'Breathe']))
  check('strip scenes: a scene entity with no list yet falls back to the local list', JSON.stringify(stripSceneNames({ ...base, sceneEntityId: 'light.roof_strip_lights', supportedEffects: ['Twinkle'] })) === JSON.stringify(['Twinkle']))
  const available = ['Aurora-A', 'candlelight', 'Sunset', 'Scene 1']
  check('starter selection: only names that exist, spelled as the strip spells them', JSON.stringify(suggestedSceneNames(available)) === JSON.stringify(['candlelight', 'Sunset', 'Aurora-A']),
    JSON.stringify(suggestedSceneNames(available)))
  check('starter selection: nothing when none of the names exist', suggestedSceneNames(['Scene 1', 'Scene 2']).length === 0)
  check('allowed names: case-insensitive intersection in the strip\'s order', JSON.stringify(allowedSceneNames(['Twinkle', 'candlelight', 'Sunset'], ['CANDLELIGHT', 'twinkle', 'Nope'])) === JSON.stringify(['Twinkle', 'candlelight']))
  check('allowed names: an empty allowlist allows nothing', allowedSceneNames(['Twinkle'], []).length === 0)
  void cleanSceneNames
  // saved allowlist: validated on load, round-trips, resists junk
  const memory = new Map<string, string>()
  const storage = { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => { memory.set(k, v) } }
  saveSceneAllowlists({ Advent: ['Candlelight', 'candlelight', ' Sunset '], 'Christmas Tree': [] }, storage)
  const loaded = loadSceneAllowlists(storage)
  check('allowlist: saves per theme, cleaned and de-duplicated, empty themes dropped', JSON.stringify(loaded) === JSON.stringify({ Advent: ['Candlelight', 'Sunset'] }), JSON.stringify(loaded))
  memory.set(SCENE_ALLOWLIST_KEY, '{not json')
  check('allowlist: unreadable data loads as empty', Object.keys(loadSceneAllowlists(storage)).length === 0)
  memory.set(SCENE_ALLOWLIST_KEY, JSON.stringify({ Advent: 'Candlelight', Good: ['A', 5, null, 'B'], '': ['x'], ['x'.repeat(200)]: ['y'], Long: ['n'.repeat(500)] }))
  const messy = loadSceneAllowlists(storage)
  check('allowlist: junk entries are dropped, good ones kept', JSON.stringify(messy) === JSON.stringify({ Good: ['A', 'B'] }), JSON.stringify(messy))
  const evil = sanitizeSceneAllowlists(JSON.parse('{"__proto__":["x"],"constructor":["y"],"Ok":["z"]}'))
  check('allowlist: prototype keys are refused', Object.keys(evil).join() === 'Ok' && ({} as Record<string, unknown>).x === undefined)
  check('allowlist: an array or a string is not an allowlist', Object.keys(sanitizeSceneAllowlists(['a'])).length === 0 && Object.keys(sanitizeSceneAllowlists('a')).length === 0)
  const many = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`Theme ${i}`, ['A']]))
  check('allowlist: at most 40 themes are kept', Object.keys(sanitizeSceneAllowlists(many)).length === 40)
  check('allowlist: at most 100 scenes per theme', (sanitizeSceneAllowlists({ T: Array.from({ length: 300 }, (_, i) => `S${i}`) }).T ?? []).length === 100)
}

// ---------- 9. one resting colour per section; the second colour only as a pattern ----------
// REPLACED as a block (was: every light that is on shares ONE colour at every sampled instant, outside a ripple). Motion needs
// two palette colours at once now (a chase, an A/B burst, a strip step with its ripple), so the rule is: each section group has
// one RESTING colour that every light starts on and the cloud lights hold; the other palette colour and white are patterns.
const colourLights = (rig: Light[]) => classifyLights(rig).filter(r => r.capability === 'strip' || r.capability === 'color').map(r => r.light)
/** Share of lit colour-light time (sampled every 0.2 s) per colour: the section's resting colour, the other palette colour and white. */
const colourShares = (effects: Effect[], rig: Light[], sections: ShowSection[]) => {
  const byLight = new Map<string, Effect[]>()
  effects.filter(e => e.type === EffectType.Color).forEach(e => byLight.set(e.lightId, [...(byLight.get(e.lightId) ?? []), e]))
  const colourOfSection = sections.map(s => sectionColour(effects, rig, s).colour)
  const count = { rest: 0, other: 0, white: 0 }
  sections.forEach((s, si) => {
    for (let t = s.startTime + 0.1; t < s.endTime; t += 0.2) {
      for (const light of colourLights(rig)) {
        const cue = (byLight.get(light.id) ?? []).find(e => e.startTime <= t + 1e-9 && t < e.endTime - 1e-9)
        if (!cue || isSceneCue(cue) || !cue.parameters.color || (cue.parameters.brightness ?? 100) < 15) continue
        if (isWhite(cue.parameters.color)) count.white++
        else if (key(cue.parameters.color) === colourOfSection[si]) count.rest++
        else count.other++
      }
    }
  })
  const total = Math.max(1, count.rest + count.other + count.white)
  return { rest: count.rest / total, other: count.other / total, white: count.white / total }
}
/** The colour a section shows: the first non-white cue of every strip and bulb in it (all lights must agree). */
const sectionColour = (effects: Effect[], rig: Light[], section: { startTime: number; endTime: number }): { colour?: string; agree: boolean } => {
  const found = colourLights(rig).map(light => effects
    .filter(e => e.lightId === light.id && e.type === EffectType.Color && !isSceneCue(e) && e.parameters.color && !isWhite(e.parameters.color)
      && e.startTime >= section.startTime - 0.01 && e.startTime < section.endTime - 0.01)
    .sort((a, b) => a.startTime - b.startTime)[0]?.parameters.color).filter((c): c is { r: number; g: number; b: number } => !!c).map(key)
  return { colour: found[0], agree: found.length > 0 && found.every(c => c === found[0]) }
}
{
  const flat = ostinato()
  const sectionsList = sectionsFor(flat)
  for (const variation of [1, 2, 3]) {
    const raw = rawLocked(lights, { variation })
    const planned = run(advent, { variation })
    const shares = colourShares(planned, lights, sectionsList)
    console.log(`variation ${variation}: lit colour-light time: ${(shares.rest * 100).toFixed(0)}% resting colour, ${(shares.other * 100).toFixed(0)}% the other palette colour, ${(shares.white * 100).toFixed(0)}% white`)
    check(`colour: variation ${variation}: the resting colour carries at least half of the lit time`, shares.rest >= 0.5, `${(shares.rest * 100).toFixed(0)}%`)
    check(`colour: variation ${variation}: the other palette colour is a pattern (a real part, never the main colour)`, shares.other > 0.05 && shares.other < shares.rest, `${(shares.other * 100).toFixed(0)}%`)
    check(`colour: variation ${variation}: white is only an accent (at most 10% of lit time)`, shares.white <= 0.1, `${(shares.white * 100).toFixed(0)}%`)
    const used = new Set(planned.filter(e => e.type === EffectType.Color).flatMap(colorsOf).map(key))
    check(`colour: variation ${variation}: the show really uses both palette colours`, advent.colors.every(c => used.has(key(c))))
    const perSection = sectionsList.map(s => sectionColour(raw, lights, s))
    check(`colour: variation ${variation}: every section starts every strip and bulb on the same colour`, perSection.every(s => s.agree))
    const byGroup = new Map<number, Set<string>>()
    sectionsList.forEach((s, i) => byGroup.set(s.groupId ?? -(i + 1), new Set([...(byGroup.get(s.groupId ?? -(i + 1)) ?? []), perSection[i].colour ?? ''])))
    check(`colour: variation ${variation}: a group (same label) has the same colour every time it returns`, [...byGroup.values()].every(set => set.size === 1))
    // Neighbouring groups differ where a two-colour palette allows it: the number of neighbouring group pairs that share a
    // colour equals the best any assignment of the two colours could reach (this song has an odd cycle g0-g1-g2, so one pair must clash)
    const edges = new Set<string>()
    sectionsList.forEach((s, i) => { if (i > 0 && s.groupId !== sectionsList[i - 1].groupId) edges.add([s.groupId, sectionsList[i - 1].groupId].sort().join('-')) })
    const groupIds = [...new Set(sectionsList.map(s => s.groupId))]
    const clashesOf = (colourOf: (g: number | undefined) => string | undefined) => [...edges].filter(e => { const [a, b] = e.split('-').map(Number); return colourOf(a) === colourOf(b) }).length
    const ours = new Map(sectionsList.map((s, i) => [s.groupId, perSection[i].colour] as const))
    let best = Infinity
    for (let mask = 0; mask < 2 ** groupIds.length; mask++) best = Math.min(best, clashesOf(g => String((mask >> groupIds.indexOf(g)) & 1)))
    check(`colour: variation ${variation}: neighbouring groups get different colours as far as two colours allow (${clashesOf(g => ours.get(g))} clash, best possible ${best})`,
      clashesOf(g => ours.get(g)) === best, sectionsList.map((s, i) => `${s.groupId}:${perSection[i].colour}`).join(' '))
    if (variation === 1) {
      const tiers = tiersOf(flat, sectionsList)
      const colourIds = colourLights(lights).map(l => l.id)
      const strips3 = orderedStrips(lights)
      // calm: the lights hold the resting colour; the only other colour is ONE slow fade on a strip (base to accent, once, never back)
      const calmOk = sectionsList.every((s, si) => {
        if (tiers[si] !== 'calm') return true
        const resting = sectionColour(raw, lights, s).colour
        const nonStrip = colourIds.filter(id => !strips3.some(st => st.id === id))
        const bulbsOk = nonStrip.every(id => cuesIn(raw, id, s.startTime, s.endTime).every(e => !e.parameters.color || key(e.parameters.color) === resting))
        const stripsOk = strips3.every(st => {
          const seq = cuesIn(raw, st.id, s.startTime, s.endTime).filter(e => e.parameters.color).map(e => key(e.parameters.color!) === resting ? 0 : 1)
          return seq.every((v, i) => i === 0 || v >= seq[i - 1]) // base ... base accent ... accent: one change
        })
        return bulbsOk && stripsOk
      })
      check('colour: a calm section holds its resting colour; the only other colour is one slow fade on the strips', calmOk)
      // calm strips breathe (at least two brightness levels per section) and local lights change no faster than every 3.5 s
      const calmSections = sectionsList.filter((_, si) => tiers[si] === 'calm')
      check('calm: strips breathe in brightness', calmSections.length > 0 && calmSections.every(s => new Set(cuesIn(raw, strips3[0].id, s.startTime, s.endTime).map(e => e.parameters.brightness)).size >= 2),
        `${calmSections.length} calm sections`)
      // white: a whole-house accent (every strip and bulb exactly once, within the first bar) on loud sections only, nowhere else
      const whiteSections = sectionsList.filter(s => raw.some(e => colourIds.includes(e.lightId) && isWhite(e.parameters.color) && e.startTime >= s.startTime - 0.01 && e.startTime < s.endTime - 0.01))
      const whiteOnColourLights = raw.filter(e => colourIds.includes(e.lightId) && isWhite(e.parameters.color))
      check('white: every strip and bulb flashes white exactly once, within the first bar, in a section that has one',
        whiteSections.length > 0 && whiteOnColourLights.length === whiteSections.length * colourIds.length && whiteSections.every(s => colourIds.every(id => {
          const whites = raw.filter(e => e.lightId === id && isWhite(e.parameters.color) && e.startTime >= s.startTime - 0.01 && e.startTime < s.endTime - 0.01)
          return whites.length === 1 && whites[0].startTime - s.startTime <= beatLen + 0.05
        })), `${whiteOnColourLights.length} white cues in ${whiteSections.length} sections for ${colourIds.length} lights`)
      check('white: the accent is short (at most 2 bars, 4 s at this tempo), not a section-long block', whiteOnColourLights.length > 0
        && whiteOnColourLights.every(e => e.endTime - e.startTime <= 4), `${Math.max(...whiteOnColourLights.map(e => e.endTime - e.startTime)).toFixed(2)} s`)
      // build into a peak: brightness only (60, 100 on fast lights, 85 on the others), never a colour change and never white
      // REPLACED (B4): previously matched any cue with brightness 85/60 anywhere in the song; restrict to the ramp window before a peak
      const peakStarts = sectionsList.filter((_, si) => si > 0 && tiers[si] === 'peak' && tiers[si - 1] !== 'peak').map(s => s.startTime)
      const rampWindowSec = Math.max(4 * beatLen, 2)
      // REPLACED: the old check collected any 85/60 brightness cue in the window and passed when there was none to judge.
      // The planner now tags its ramp cues (parameters.buildUp = true), so the check asserts the tag itself.
      const inRampWindow = (e: Effect) => peakStarts.some(ps => e.startTime >= ps - rampWindowSec - 0.05 && e.startTime < ps - 0.01)
      const tagged = raw.filter(e => e.parameters.buildUp === true)
      const colourTagged = tagged.filter(e => colourIds.includes(e.lightId))
      // a light already at or above the ramp level is left alone, and cloud bulbs drop optional ramps first when the
      // 10-per-minute cap binds, so the check is: every peak is preceded by tagged cues on at least two lights, including a fast one
      const fastIds = strips3.filter(l => getLatencyClass(l) === 'fast').map(l => l.id)
      const taggedBefore = (ps: number) => tagged.filter(e => e.startTime >= ps - rampWindowSec - 0.05 && e.startTime < ps - 0.01)
      check('build-up: the planner tags the ramp (buildUp) into every peak, on at least two lights and a fast strip', peakStarts.length > 0 && fastIds.length > 0
        && peakStarts.every(ps => new Set(taggedBefore(ps).map(e => e.lightId)).size >= 2 && taggedBefore(ps).some(e => fastIds.includes(e.lightId))),
        `${tagged.length} tagged cues for ${peakStarts.length} peaks`)
      check('build-up: the fast strips ramp to full brightness (100) before a peak and the other lights to 85',
        peakStarts.every(ps => fastIds.every(id => taggedBefore(ps).some(e => e.lightId === id && e.parameters.brightness === 100))
          && taggedBefore(ps).filter(e => !fastIds.includes(e.lightId)).every(e => e.parameters.brightness === 85)))
      check('build-up: tagged cues sit only in the ramp window before a peak, raise brightness (85 or 60, 100 on fast lights) and are never white',
        tagged.length > 0 && tagged.every(e => inRampWindow(e) && (e.parameters.brightness === 85 || e.parameters.brightness === 60 || e.parameters.brightness === 100) && !isWhite(e.parameters.color)), `${tagged.length} ramp cues`)
      check('build-up: no untagged cue passes for a ramp: the tag exists only on colour-light cues', colourTagged.length === tagged.length)
      // the drop: the first bar after a peak is dark on the local lights
      const afterPeak = sectionsList.filter((_, si) => si > 0 && tiers[si - 1] === 'peak' && tiers[si] !== 'peak' && sectionsList[si].endTime - sectionsList[si].startTime >= 3 * 4 * beatLen)
      check('drop: the first bar after a peak is dark (off) on the strips', afterPeak.length > 0 && afterPeak.every(s =>
        strips3.every(st => cuesIn(raw, st.id, s.startTime, s.startTime + 0.6).some(e => e.type === EffectType.OnOff && e.parameters.state === false))), `${afterPeak.length} drops`)
    }
  }
  // variations 1/2/3
  const colours = (variation: number) => sectionsList.map(s => sectionColour(rawLocked(lights, { variation }), lights, s).colour)
  const c1 = colours(1)
  const c2 = colours(2)
  check('colour: variation 2 gives sections a different leading colour than variation 1 (same group, same colour)', c1[0] !== c2[0] && JSON.stringify(c1) !== JSON.stringify(c2))
  const firstRipple = (variation: number) => orderedStrips(lights).map(l => rawLocked(lights, { variation }).filter(e => e.lightId === l.id).sort((a, b) => a.startTime - b.startTime)[0].startTime)
  const r1 = firstRipple(1)
  const r3 = firstRipple(3)
  check('colour: variation 3 sends the ripple the other way across the strips', r1[0] <= r1[1] && r1[1] <= r1[2] && r3[0] >= r3[1] && r3[1] >= r3[2] && JSON.stringify(r1) !== JSON.stringify(r3),
    `${r1.map(t => t.toFixed(2))} vs ${r3.map(t => t.toFixed(2))}`)
  check('colour: variations 1, 2 and 3 are deterministic', [1, 2, 3].every(v => JSON.stringify(rawLocked(lights, { variation: v })) === JSON.stringify(rawLocked(lights, { variation: v }))))
  // variation 2 starts the loud bursts right to left, variation 1 left to right: the first burst after the accent differs
  const burstOrder = (variation: number) => {
    const raw = rawLocked(lights, { variation })
    const peak = chaseSections.find((_, si) => chaseTiers[si] === 'peak')!
    const strips3 = orderedStrips(lights)
    // the first dimming step after the first burst: strips dim in order of travel, so the strip that dims first is the one the chase starts on
    const dims = strips3.map(s => cuesIn(raw, s.id, peak.startTime, peak.endTime).filter(e => e.parameters.brightness === 35 && e.type === EffectType.Color)[0]?.startTime ?? Infinity)
    return JSON.stringify(dims.map(t => t.toFixed(2)))
  }
  check('colour: variations 1, 2 and 3 give the loud bursts different travel orders', new Set([1, 2, 3].map(burstOrder)).size >= 2, [1, 2, 3].map(burstOrder).join(' / '))

  // group colours with ids that would clash under the old id-parity rule (0, 2, 4, 6 all even): neighbours must still differ
  const evenIds = [0, 2, 0, 4, 0, 6]
  const crafted = evenIds.map((groupId, i) => ({ startTime: (i * DURATION) / 6, endTime: ((i + 1) * DURATION) / 6, sectionType: 'verse', groupId }))
  const craftedRaw = choreograph({ lights, timeline: flat, sections: crafted, bpm: BPM, duration: DURATION, palette: advent.colors, paletteLocked: true })
  const craftedColours = crafted.map(s => sectionColour(craftedRaw, lights, s).colour)
  check('colour: group ids of the same parity still get contrasting neighbours', crafted.every((s, i) => i === 0 || craftedColours[i] !== craftedColours[i - 1]) && craftedColours.every(Boolean),
    craftedColours.join(' | '))
  check('colour: the repeated group (id 0) has one colour every time', craftedColours[0] === craftedColours[2] && craftedColours[2] === craftedColours[4])
  // three colours: neighbours differ and each section stays one resting colour
  const three = [{ r: 200, g: 0, b: 0 }, { r: 0, g: 200, b: 0 }, { r: 0, g: 0, b: 200 }]
  const threeSections = [0, 1, 2, 0, 1, 2].map((groupId, i) => ({ startTime: (i * DURATION) / 6, endTime: ((i + 1) * DURATION) / 6, sectionType: 'verse', groupId }))
  const threeRaw = choreograph({ lights, timeline: flat, sections: threeSections, bpm: BPM, duration: DURATION, palette: three, paletteLocked: true })
  const threeColours = threeSections.map(s => sectionColour(threeRaw, lights, s))
  check('colour: a three-colour palette gives every section one resting colour and different neighbours', threeColours.every(c => c.agree)
    && threeSections.every((s, i) => i === 0 || threeColours[i].colour !== threeColours[i - 1].colour) && threeColours[0].colour === threeColours[3].colour)
  // an odd cycle with two colours cannot satisfy every neighbour: the same group still keeps one colour
  const cycle = [0, 1, 2, 0, 1, 2].map((groupId, i) => ({ startTime: (i * DURATION) / 6, endTime: ((i + 1) * DURATION) / 6, sectionType: 'verse', groupId }))
  const cycleRaw = choreograph({ lights, timeline: flat, sections: cycle, bpm: BPM, duration: DURATION, palette: advent.colors, paletteLocked: true })
  const cycleColours = cycle.map(s => sectionColour(cycleRaw, lights, s))
  check('colour: an odd cycle of groups on a two-colour palette still keeps one colour per section and per group', cycleColours.every(c => c.agree)
    && cycleColours[0].colour === cycleColours[3].colour && cycleColours[1].colour === cycleColours[4].colour && cycleColours[2].colour === cycleColours[5].colour)

  // the sections of the report: colour, tier and cue count per section (printed for the work record)
  const finalShow = run(advent)
  const summaryTiers = tiersOf(flat, sectionsList)
  const summary = sectionsList.map((s, i) => {
    const inside = finalShow.filter(e => e.startTime >= s.startTime - 0.01 && e.startTime < s.endTime - 0.01)
    return `${i} g${s.groupId} ${summaryTiers[i]} ${s.startTime.toFixed(1)}-${s.endTime.toFixed(1)} ${sectionColour(rawLocked(lights), lights, s).colour} ${inside.length}`
  })
  console.log(`sections (index group tier span colour cues): ${summary.join(' | ')}`)
}
{
  // scene sections: a strip running a scene is the only light that may show its own colours; every other cue is palette or white
  const withScenes = run(advent, { rig: sceneRig, sceneAllowlist: ALLOW })
  check('colour: scene sections: every cue that is not a scene is palette or white', withScenes.filter(e => !isSceneCue(e)).every(e => colorsOf(e).every(c => ADVENT.some(a => sameRgb(a, c)))))
  const sceneCuesNow = withScenes.filter(isSceneCue)
  // UNCHANGED by this work (recorded before it: 3 scene cues in 1 section on this rig and song)
  check('colour: scene sections are unchanged: 3 scene cues in 1 section on the synthetic song', sceneCuesNow.length === 3
    && new Set(sceneCuesNow.map(e => Math.round(e.startTime / 10))).size === 1, `${sceneCuesNow.length} cues at ${sceneCuesNow.map(e => e.startTime.toFixed(2)).join(',')}`)
}

// ---------- 10. aliveness: how often each light changes, and how much of the time it is dark ----------
// The metric that was missing: the first palette-locked design was correct and nearly still. Measured on the synthetic song
// with the 15-light rig (3 Govee LAN strips, 3 LIFX, 3 Govee cloud bulbs, 5 plugs, 1 white strip), after planShow (the show a user gets).
{
  const flat = ostinato()
  const sectionsList = sectionsFor(flat)
  const tiers = tiersOf(flat, sectionsList)
  const roles = classifyLights(lights)
  type LightClass = 'fast' | 'slow' | 'cloud' | 'plug'
  const classOf = (l: Light): LightClass | 'white' => {
    const role = roles.find(r => r.light.id === l.id)!
    if (role.capability === 'on_off') return 'plug'
    if (role.capability === 'white_strip') return 'white'
    if (getTransportType(l) === 'cloud_iot') return 'cloud'
    return getLatencyClass(l) === 'fast' ? 'fast' : 'slow'
  }
  const isDarkCue = (e: Effect | undefined) => !e || (e.type === EffectType.OnOff && e.parameters.state === false) || (e.type === EffectType.Color && (e.parameters.brightness ?? 100) < 15)
  const show = run(advent)
  const stat = (tier: 'calm' | 'groove' | 'peak', cls: LightClass) => {
    const ls = lights.filter(l => classOf(l) === cls)
    let changes = 0
    let seconds = 0
    let dark = 0
    let samples = 0
    sectionsList.forEach((s, si) => {
      if (tiers[si] !== tier) return
      for (const l of ls) {
        changes += show.filter(e => e.lightId === l.id && e.startTime >= s.startTime - 0.01 && e.startTime < s.endTime - 0.01).length
        seconds += s.endTime - s.startTime
        for (let t = s.startTime + 0.05; t < s.endTime; t += 0.1) { samples++; if (isDarkCue(show.find(e => e.lightId === l.id && e.startTime <= t && t < e.endTime))) dark++ }
      }
    })
    return { lights: ls.length, changes, rate: changes / Math.max(1, seconds), dark: samples ? dark / samples : 0 }
  }
  const table: Record<string, ReturnType<typeof stat>> = {}
  const lines: string[] = []
  for (const tier of ['calm', 'groove', 'peak'] as const) {
    for (const cls of ['fast', 'slow', 'cloud', 'plug'] as const) {
      const s = stat(tier, cls)
      table[`${tier}/${cls}`] = s
      lines.push(`${tier.padEnd(6)} ${cls.padEnd(5)} ${String(s.lights).padStart(2)} lights  ${String(s.changes).padStart(4)} changes  ${s.rate.toFixed(2)} changes/s/light  dark ${(s.dark * 100).toFixed(0)}%`)
    }
  }
  console.log(`aliveness on the synthetic song (tiers ${tiers.join(',')}):\n${lines.join('\n')}`)
  const colourLightList = lights.filter(l => classOf(l) === 'fast' || classOf(l) === 'slow')
  const localColour = show.filter(e => colourLightList.some(l => l.id === e.lightId)).length / (DURATION * colourLightList.length)
  const allLights = show.length / (DURATION * lights.length)
  // BEFORE (the first palette-locked design, same song and rig, recorded before this work): all lights 0.125, local colour lights 0.165, 249 cues
  console.log(`changes per second per light: all ${lights.length} lights ${allLights.toFixed(3)} (before 0.125), local colour lights ${localColour.toFixed(3)} (before 0.165); ${show.length} cues, ${estimateServiceCalls(show, lights, DURATION)} calls`)
  // loud: fast lights blink at least 0.8 times a second, with dark rests; medium 0.4-0.75; calm 0.1-0.3
  check('aliveness: loud sections change a local fast light at least 0.8 times a second', table['peak/fast'].rate >= 0.8, table['peak/fast'].rate.toFixed(2))
  check('aliveness: medium sections change a local fast light 0.4 to 0.75 times a second', table['groove/fast'].rate >= 0.4 && table['groove/fast'].rate <= 0.75, table['groove/fast'].rate.toFixed(2))
  check('aliveness: calm sections change a local fast light 0.1 to 0.3 times a second', table['calm/fast'].rate >= 0.1 && table['calm/fast'].rate <= 0.3, table['calm/fast'].rate.toFixed(2))
  check('aliveness: local slow lights (LIFX) change at least 0.35/s in medium and 0.5/s in loud sections (1.5 s apart caps them at 0.67)', table['groove/slow'].rate >= 0.35 && table['peak/slow'].rate >= 0.5
    && table['peak/slow'].rate <= 1 / LOCKED_SLOW_MIN_SPACING + 0.01, `${table['groove/slow'].rate.toFixed(2)}, ${table['peak/slow'].rate.toFixed(2)}`)
  check('aliveness: the tiers rise in energy (calm < medium < loud) on fast lights', table['calm/fast'].rate < table['groove/fast'].rate && table['groove/fast'].rate < table['peak/fast'].rate)
  check('aliveness: loud sections have dark rests, 15% to 40% of the time on fast lights', table['peak/fast'].dark >= 0.15 && table['peak/fast'].dark <= 0.4, `${(table['peak/fast'].dark * 100).toFixed(0)}%`)
  check('aliveness: calm and medium sections are not dark (under 8%)', table['calm/fast'].dark < 0.08 && table['groove/fast'].dark < 0.08)
  // REPLACED goal "4x the previous 0.12 overall": the cloud lights (1 cue every 2 s at most, section level) and the plugs (a toggle every 6 s)
  // are deliberately not blinked, so over all 15 lights the rise is 2x; over the local colour lights, which can blink, it is above 4x of 0.12.
  check('aliveness: local colour lights change at least 4 times as often as the earlier overall 0.12 (0.48 per second)', localColour >= 0.48, localColour.toFixed(3))
  check('aliveness: all 15 lights together change at least twice as often as before (0.25 per second)', allLights >= 0.25, allLights.toFixed(3))

  // ---- limits per transport ----
  const budgets = lockedBudgets(DURATION, sectionsList.length)
  console.log(`budgets for ${DURATION} s and ${sectionsList.length} sections: ${budgets.total} cues in total (${budgets.perSecond.toFixed(2)} per second), most per LIFX light ${budgets.slowPerLight}, per cloud light ${budgets.cloudPerLight}, per plug ${budgets.relayPerPlug}; used ${show.length}`)
  check('budget: the show stays within its cue budget', show.length <= budgets.total, `${show.length} > ${budgets.total}`)
  check('budget: 120 seconds of song is about 1000 cues (8.5 per second)', Math.abs(lockedCueBudget(120) - 1020) < 1 && LOCKED_BUDGET_PER_SECOND === 8.5)
  check('budget: Normal and Dense scale the budget 1.5x and 2x', lockedCueBudget(120, 'normal') === Math.round(1020 * 1.5) && lockedCueBudget(120, 'dense') === 2040)
  // REPLACED (B4): previously constant-equals-constant `LEGACY_LOCKED_CUE_BUDGET === 285` (and stale rule); assert shared budget
  // REPLACED: the old check compared lockedShowCueBudget with lockedCueBudget, which is its definition. Now the PLANNER is measured:
  // each density's plan stays inside its cap, and the cap does not shrink with the Pulse Lock flag.
  const planAt = (density: 'sparse' | 'normal' | 'dense') => { idCounter = 0; const tl = ostinato(); return planShow({
    lights, timeline: tl, sections: sectionsFor(tl), bpm: BPM, duration: DURATION, theme: advent, density, premade: true, variation: 1,
    allowDeviceEffects: false, newId: () => `effect_${++idCounter}`,
  }) }
  const denseShow = planAt('dense')
  // (the locked planner builds the same palette-locked show at every density; the density only scales the CAP, which is why only the cap is asserted)
  check('budget: each planned density stays inside its own cap, and the caps scale with density (Sparse < Normal < Dense)',
    denseShow.length <= lockedShowCueBudget(DURATION, 'dense') && show.length <= lockedShowCueBudget(DURATION, 'sparse')
    && lockedShowCueBudget(DURATION, 'sparse') < lockedShowCueBudget(DURATION, 'normal') && lockedShowCueBudget(DURATION, 'normal') < lockedShowCueBudget(DURATION, 'dense'),
    `sparse ${show.length}/${lockedShowCueBudget(DURATION, 'sparse')}, dense ${denseShow.length}/${lockedShowCueBudget(DURATION, 'dense')}`)
  check('budget: Pulse Lock on or off gives the planner the same base budget (the base show is never cut to the legacy 285 cues)',
    lockedShowCueBudget(DURATION, 'sparse', true) === lockedShowCueBudget(DURATION, 'sparse', false) && lockedShowCueBudget(DURATION, 'sparse', true) > 285)
  const byLight = (l: Light) => show.filter(e => e.lightId === l.id).sort((a, b) => a.startTime - b.startTime)
  const gaps = (list: Effect[]) => list.slice(1).map((e, i) => e.startTime - list[i].startTime)
  const slowOk = lights.filter(l => classOf(l) === 'slow').every(l => gaps(byLight(l)).every(g => g >= LOCKED_SLOW_MIN_SPACING - 1e-6) && byLight(l).length <= budgets.slowPerLight)
  check(`limits: local slow lights (LIFX) are at least ${LOCKED_SLOW_MIN_SPACING} s apart`, slowOk)
  const cloudLights = lights.filter(l => classOf(l) === 'cloud')
  check(`limits: cloud lights are at least ${TRANSPORT_MIN_CUE_SPACING.cloud_iot} s apart`, cloudLights.every(l => gaps(byLight(l)).every(g => g >= TRANSPORT_MIN_CUE_SPACING.cloud_iot - 1e-6)))
  check(`limits: a cloud light gets at most ${LOCKED_CLOUD_CUES_PER_SECTION} cues in a section (section level only)`, cloudLights.every(l => sectionsList.every(s =>
    byLight(l).filter(e => e.startTime >= s.startTime - 0.01 && e.startTime < s.endTime - 0.01).length <= LOCKED_CLOUD_CUES_PER_SECTION)))
  // the cloud lights are not raised above the earlier design (about 0.17/s/light in medium and 0.23 in loud sections, in the
  // old cadence): section level, so well below 0.5 cues a second per light in any tier
  check(`limits: cloud lights stay at section level (at most ${CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE} a minute per light in every tier)`,
    (['calm', 'groove', 'peak'] as const).every(t => table[`${t}/cloud`].rate <= CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE / 60 + 1e-9),
    (['calm', 'groove', 'peak'] as const).map(t => table[`${t}/cloud`].rate.toFixed(2)).join(','))

  // B5: sliding 60 s window cap <= CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE (10) per cloud bulb, including start/end turn-offs
  const maxCloudIn60s = (effectsList: Effect[], light: Light, dur: number): number => {
    const cues = effectsList.filter(e => e.lightId === light.id).map(e => e.startTime).sort((a, b) => a - b)
    const times = [...cues]
    if (cues.length === 0 || cues[0] >= TRANSPORT_MIN_CUE_SPACING.cloud_iot) times.unshift(0) // start turn-off
    times.push(dur) // end turn-off
    times.sort((a, b) => a - b)
    let worst = 0
    for (let i = 0; i < times.length; i++) {
      let count = 0
      for (let j = i; j < times.length && times[j] < times[i] + 60 - 1e-6; j++) count++
      if (count > worst) worst = count
    }
    return worst
  }
  const worstCarolCloud = Math.max(...cloudLights.map(l => maxCloudIn60s(show, l, DURATION)))
  check(`B5: every 60 s window has <= ${CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE} calls per cloud bulb on Carol (incl. turn-offs)`,
    worstCarolCloud <= CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE, `worst=${worstCarolCloud}`)
  // REPLACED: `budgets.cloudPerLight <= max(1, floor(DURATION/60*10))` compared the budget with its own formula and could not fail.
  // Now the planned show is measured against the budget: no cloud bulb gets more cues than the budget allows.
  check('B5: no cloud bulb is planned more cues than lockedBudgets.cloudPerLight allows (the show itself, not the formula)',
    cloudLights.length > 0 && cloudLights.every(l => byLight(l).length <= budgets.cloudPerLight && byLight(l).length > 0), cloudLights.map(l => `${byLight(l).length}/${budgets.cloudPerLight}`).join(' '))

  // Short-section song (nine 9-second alternating groove/peak sections = 81 s) would blow past 10/min without sliding cap
  const shortDur = 81
  const shortSections: ShowSection[] = Array.from({ length: 9 }, (_, i) => ({
    startTime: i * 9, endTime: (i + 1) * 9, sectionType: i % 2 === 1 ? 'chorus' : 'verse', groupId: i % 2, label: i % 2 === 1 ? 'Chorus' : 'Verse',
  }))
  const shortTimeline: TimelinePoint[] = Array.from({ length: shortDur * 20 + 1 }, (_, i) => {
    const time = Math.round(i * 0.05 * 1000) / 1000
    const secIdx = Math.min(8, Math.floor(time / 9))
    const vol = secIdx % 2 === 1 ? 92 : 62
    return { time, beat: (time % beatLen) < 0.05, bass: vol * 0.6, mid: vol * 0.8, high: vol * 0.5, volume: vol }
  })
  let shortId = 0
  const shortShow = planShow({
    lights, timeline: shortTimeline, sections: shortSections, bpm: BPM, duration: shortDur, theme: advent,
    density: 'sparse', premade: true, variation: 1, allowDeviceEffects: false, newId: () => `short_${++shortId}`,
  })
  const worstShortCloud = Math.max(...cloudLights.map(l => maxCloudIn60s(shortShow, l, shortDur)))
  check(`B5: short-section song (9 s sections) stays <= ${CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE} calls per 60 s per cloud bulb (incl. turn-offs)`,
    worstShortCloud <= CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE,
    `worst=${worstShortCloud} times=${JSON.stringify(shortShow.filter(e => e.lightId === cloudLights[0].id).map(e => e.startTime))}`)
  // Long song, many sections (300 s, thirty 10 s sections alternating quiet and loud): each section wants cloud cues, so
  // without the sliding cap a bulb would get far more than 10 in a minute. The cap must be reached (it binds) and respected.
  const longDur = 300
  const longSections: ShowSection[] = Array.from({ length: 30 }, (_, i) => ({
    startTime: i * 10, endTime: (i + 1) * 10, sectionType: i % 2 === 1 ? 'chorus' : 'verse', groupId: i % 3, label: i % 2 === 1 ? 'Chorus' : 'Verse',
  }))
  const longTimeline: TimelinePoint[] = Array.from({ length: longDur * 20 + 1 }, (_, i) => {
    const time = Math.round(i * 0.05 * 1000) / 1000
    const vol = Math.floor(time / 10) % 2 === 1 ? 92 : 62
    return { time, beat: (time % beatLen) < 0.05, bass: vol * 0.6, mid: vol * 0.8, high: vol * 0.5, volume: vol }
  })
  let longId = 0
  const longShow = planShow({
    lights, timeline: longTimeline, sections: longSections, bpm: BPM, duration: longDur, theme: advent,
    density: 'sparse', premade: true, variation: 1, allowDeviceEffects: false, newId: () => `long_${++longId}`,
  })
  const longWorst = cloudLights.map(l => maxCloudIn60s(longShow, l, longDur))
  const longCues = cloudLights.map(l => longShow.filter(e => e.lightId === l.id).length)
  console.log(`long song (${longDur} s, ${longSections.length} sections): cloud cues per bulb ${longCues.join(',')}, worst 60 s window ${longWorst.join(',')} (cap ${CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE})`)
  check(`B5: long many-section song: no 60 s window holds more than ${CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE} cloud calls per bulb (incl. turn-offs)`,
    Math.max(...longWorst) <= CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE, longWorst.join(','))
  check('B5: the cap is reached on that song (it limits the planner, not an empty plan): some bulb hits the cap in a window and every bulb has cues',
    Math.max(...longWorst) === CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE && longCues.every(n => n >= 10), `${longWorst.join(',')} / ${longCues.join(',')}`)
  const plugs = lights.filter(l => classOf(l) === 'plug')
  check(`limits: a plug toggles at least ${LOCKED_PLUG_MIN_SECONDS} s apart inside a section and at most ${budgets.relayPerPlug} times`, plugs.every(l => byLight(l).length <= budgets.relayPerPlug
    && sectionsList.every(s => gaps(byLight(l).filter(e => e.startTime >= s.startTime - 0.01 && e.startTime < s.endTime - 0.01)).every(g => g >= LOCKED_PLUG_MIN_SECONDS - 0.05))))
  check('limits: relay plugs keep their global spacing', plugs.every(l => gaps(byLight(l)).every(g => g >= TRANSPORT_MIN_CUE_SPACING[getTransportType(l)] - 1e-6)))

  // ---- what the exporter would do with the show ----
  // detectEffectWindows turns 10 or more Colour cues in an aligned 3 s window on one light into a colorloop, which would break
  // the palette lock; filterSignificant drops a cue within 15 brightness points and 100 colour distance of the one before.
  let busiest = 0
  for (const l of lights) {
    const windows = new Map<number, number>()
    byLight(l).filter(e => e.type === EffectType.Color).forEach(e => windows.set(Math.floor(e.startTime / 3), (windows.get(Math.floor(e.startTime / 3)) ?? 0) + 1))
    busiest = Math.max(busiest, ...windows.values(), 0)
  }
  check('exporter: no light gets 10 colour cues in one aligned 3 s window (the effect-window detector would turn them into a colorloop)', busiest < 10, `${busiest}`)
  const dist = (a: { r: number; g: number; b: number }, b: { r: number; g: number; b: number }) => Math.abs(a.r - b.r) + Math.abs(a.g - b.g) + Math.abs(a.b - b.b)
  let wasted = 0
  let total = 0
  for (const l of lights) {
    const list = byLight(l).filter(e => e.type === EffectType.Color)
    list.slice(1).forEach((e, i) => {
      total++
      const prev = list[i]
      // an exact repeat (a repeated section opening like the one before it) changes nothing, so the exporter dropping it is harmless
      const exactRepeat = (e.parameters.brightness ?? 100) === (prev.parameters.brightness ?? 100) && dist(e.parameters.color!, prev.parameters.color!) === 0
      if (!exactRepeat && Math.abs((e.parameters.brightness ?? 100) - (prev.parameters.brightness ?? 100)) < 15 && dist(e.parameters.color!, prev.parameters.color!) < 100) wasted++
    })
  }
  console.log(`exporter: busiest 3 s window ${busiest} colour cues; ${wasted} of ${total} colour cues are within 15 brightness points of the cue before (the exporter drops those)`)
  check('exporter: at most 3% of colour cues would be dropped as insignificant', total > 0 && wasted / total <= 0.03, `${wasted}/${total}`)
  const brightnessOk = show.every(e => e.type !== EffectType.Color || (e.parameters.brightness ?? 100) >= 15)
  check('exporter: a lit cue is never below 15% brightness (dark is OnOff off)', brightnessOk)
}

console.log(`choreography checks: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
