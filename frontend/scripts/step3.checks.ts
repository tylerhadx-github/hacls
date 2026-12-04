/**
 * Headless checks for Step 3 coherence (stale state, hand-edit detection, per-transport call warnings,
 * shared base+pulse budget, no competing strip changes inside a pulse window, and dark rest cue rendering data).
 * Run with `yarn check:step3`. No Vue, no network, no Home Assistant, no hardware.
 */
import {
  DARK_REST_BLOCK_COLOR,
  DARK_REST_HATCH,
  arePlanSettingsEqual,
  compareByCodePoint,
  computeTimelineHash,
  diffPlanSettings,
  exportSourceSignature,
  formatGeneratedShowSummary,
  hasTimelineHandEdits,
  isDarkRestCue,
  normalizePlanSettings,
  planSettingsFor,
  planShowDetailed,
  restoreGeneratedSnapshot,
  sanitizeGeneratedShowSnapshot,
  songKeyFor,
  type GeneratedShowSnapshot,
  type PlanSettingsSnapshot
} from '../src/services/planShow'
import { normalizeShow } from '../src/services/showNormalize'
import { sanitizeSceneAllowlists, withThemeAllowlist } from '../src/services/sceneAllowlist'
import { sceneNamesForStrips } from '../src/services/stripScenes'
import fs from 'node:fs'
import path from 'node:path'
import {
  cuesInShow,
  hoverLabelWithShowState,
  notInShowLabel,
  notInShowLaneText,
  partitionShowCues,
  pulseGroupCountText,
  showLightRefs,
  showLights
} from '../src/services/lightsInShow'
import {
  DEFAULT_PULSE_LOCK_SETTINGS,
  LEGACY_PULSE_LOCK_SETTINGS,
  pulseCallCeiling,
  type PulseLockSettings
} from '../src/services/pulseLock'
import {
  CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE,
  LOCKED_PLUG_MIN_SECONDS,
  PULSE_HIGH_CEILING_MULTIPLIER,
  lockedCueBudget,
  maxCallsInWindow
} from '../src/services/sceneChoreographer'
import {
  CALL_ESTIMATE_WARNING_THRESHOLD,
  estimateCallsByTransport,
  evaluateCallEstimateWarning,
  type TransportCallBreakdown
} from '../src/services/showCallEstimate'
import { deriveSections, labelSections, splitSectionsByPhrase } from '../src/services/songStructure'
import type { PulseOnset } from '../src/services/pulseExtractor'
import {
  COLOR_THEMES,
  EffectType,
  GlobalEffectType,
  LightType,
  type Effect,
  type GlobalEffect,
  type Light,
  type TimelinePoint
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

// Determinism guard: any Math.random call fails the run.
Math.random = () => { throw new Error('Math.random must not be used') }

const round3 = (v: number) => Math.round(v * 1000) / 1000

// ---------- 1. Stale state logic & snapshot sanitization ----------
{
  const baseSettings: PlanSettingsSnapshot = normalizePlanSettings({
    showKey: 'Carol|1336|152',
    themeName: 'Advent',
    density: 'sparse',
    premade: true,
    variation: 1,
    allowDeviceEffects: false,
    sceneAllowlist: ['Candlelight', 'Aurora-A'],
    // CHANGED 2026-12-04: this base was "the default" when the default was Pulse Lock off. The cases below ('pulseLock enabled'
    // goes stale, the 'Pulse lock off' summary) mean "from a pulse-off base", so it is the legacy off settings now, not the on default.
    pulseLock: LEGACY_PULSE_LOCK_SETTINGS
  })

  // Order/casing of sceneAllowlist normalizes identically
  const reordered = normalizePlanSettings({
    ...baseSettings,
    sceneAllowlist: ['aurora-a', 'CANDLELIGHT', 'Aurora-A']
  })
  check('stale: identical settings (even reordered/re-cased scenes) are not stale', arePlanSettingsEqual(baseSettings, reordered))

  const cases: Array<[string, Partial<PlanSettingsSnapshot>, string]> = [
    ['density', { density: 'normal' }, 'density'],
    ['variation', { variation: 2 }, 'variation'],
    ['theme', { themeName: 'Christmas Tree' }, 'theme'],
    ['allowDeviceEffects', { allowDeviceEffects: true }, 'device effects'],
    ['sceneAllowlist', { sceneAllowlist: ['Candlelight'] }, 'allowed scenes'],
    ['pulseLock enabled', { pulseLock: { ...DEFAULT_PULSE_LOCK_SETTINGS, enabled: true } }, 'pulse lock'],
    ['pulseLock scope', { pulseLock: { ...LEGACY_PULSE_LOCK_SETTINGS, scope: 'all' } }, 'pulse lock'],
    ['pulseLock band', { pulseLock: { ...LEGACY_PULSE_LOCK_SETTINGS, band: 'mid' } }, 'pulse lock'],
    ['pulseLock highCeiling', { pulseLock: { ...LEGACY_PULSE_LOCK_SETTINGS, highCeiling: true } }, 'pulse lock'],
    ['pulseLock lightIds', { pulseLock: { ...LEGACY_PULSE_LOCK_SETTINGS, lightIds: ['rig-1'] } }, 'pulse lock'],
    ['showKey (different song)', { showKey: 'Other|1800|120' }, 'song']
  ]
  for (const [label, patch, expectedDiff] of cases) {
    const next = normalizePlanSettings({ ...baseSettings, ...patch })
    const diffs = diffPlanSettings(baseSettings, next)
    check(`stale: changing ${label} triggers stale with "${expectedDiff}"`, !arePlanSettingsEqual(baseSettings, next) && diffs.includes(expectedDiff), diffs.join(','))
  }

  // Snapshot sanitizer
  const validSnap: GeneratedShowSnapshot = {
    settings: baseSettings,
    effectCount: 608,
    callCount: 491,
    pulsesKept: 0,
    timelineHash: '0123456789abcdef'
  }
  const cleaned = sanitizeGeneratedShowSnapshot({ ...validSnap, extraJunk: 'drop-me' })
  check('snapshot sanitizer: valid snapshot preserved and extra fields dropped',
    !!cleaned && cleaned.effectCount === 608 && cleaned.callCount === 491 && cleaned.timelineHash === '0123456789abcdef' && !('extraJunk' in cleaned))
  check('snapshot sanitizer: invalid/missing hash or theme rejected',
    sanitizeGeneratedShowSnapshot(null) === undefined
    && sanitizeGeneratedShowSnapshot({ settings: { themeName: '' }, timelineHash: '0123456789abcdef' }) === undefined
    && sanitizeGeneratedShowSnapshot({ settings: baseSettings, timelineHash: 'not-a-hex-hash!' }) === undefined)

  // Summary formatting
  const summaryOff = formatGeneratedShowSummary(validSnap)
  check('summary: shows theme, effects, calls, density, variation, pulse off',
    summaryOff.includes('Advent') && summaryOff.includes('608 effects') && summaryOff.includes('491 calls')
    && summaryOff.includes('Sparse') && summaryOff.includes('Variation 1') && summaryOff.includes('Pulse lock off'), summaryOff)
  const summaryOn = formatGeneratedShowSummary({
    ...validSnap,
    pulsesKept: 196,
    settings: { ...baseSettings, variation: 2, density: 'normal', pulseLock: { ...DEFAULT_PULSE_LOCK_SETTINGS, enabled: true } }
  })
  check('summary: shows pulse on with pulse count',
    summaryOn.includes('Normal') && summaryOn.includes('Variation 2') && summaryOn.includes('Pulse lock on (196 pulses)'), summaryOn)
  const summaryFallback = formatGeneratedShowSummary(null, { effectCount: 50, callCount: 40 })
  check('summary: null snapshot falls back honestly', summaryFallback.includes('50 effects') && summaryFallback.includes('40 calls'), summaryFallback)
}

// ---------- 2. Hand-edit detection ----------
{
  const e1: Effect = { id: 'a', lightId: 'l1', startTime: 0, endTime: 4, type: EffectType.Color, parameters: { color: { r: 138, g: 43, b: 226 }, brightness: 80 } }
  const e2: Effect = { id: 'b', lightId: 'l2', startTime: 4, endTime: 8, type: EffectType.OnOff, parameters: { state: false } }
  const g1: GlobalEffect = { id: 'g1', startTime: 8, endTime: 12, globalEffectType: GlobalEffectType.WipeLeft, affectsAllLights: true, spatialParameters: { speed: 5 } }
  const hash = computeTimelineHash([e1, e2], [g1])
  const snap: GeneratedShowSnapshot = {
    settings: normalizePlanSettings({ themeName: 'Advent' }),
    effectCount: 2,
    callCount: 4,
    pulsesKept: 0,
    timelineHash: hash
  }

  check('hand-edit: identical timeline (even different ids / array order) is NOT hand-edited',
    !hasTimelineHandEdits([{ ...e2, id: 'b2' }, { ...e1, id: 'a2' }], [{ ...g1, id: 'g2' }], snap))
  check('hand-edit: adding an effect is detected',
    hasTimelineHandEdits([e1, e2, { ...e1, id: 'c', startTime: 12, endTime: 14 }], [g1], snap))
  check('hand-edit: moving an effect is detected',
    hasTimelineHandEdits([{ ...e1, startTime: 0.5 }, e2], [g1], snap))
  check('hand-edit: deleting an effect is detected',
    hasTimelineHandEdits([e1], [g1], snap))
  check('hand-edit: changing effect parameters is detected',
    hasTimelineHandEdits([{ ...e1, parameters: { ...e1.parameters, brightness: 50 } }, e2], [g1], snap))
  check('hand-edit: changing global effects is detected',
    hasTimelineHandEdits([e1, e2], [], snap))
  check('hand-edit: loaded show without snapshot warns when effects exist',
    hasTimelineHandEdits([e1], [], null) && !hasTimelineHandEdits([], [], null))
}

// ---------- Shared synthetic rig & song (133 s, 152 BPM, 15 lights) ----------
const DURATION = 133
const BPM = 152
const rig: Light[] = []
const addRig = (type: LightType, extra: Partial<Light> = {}) => {
  const k = rig.length + 1
  rig.push({
    id: `rig-${k}`,
    name: `Rig ${k}`,
    type,
    position: { x: 40 + k * 30, y: 80 },
    entityId: `${type === LightType.GeenioSocket ? 'switch' : 'light'}.rig_${k}`,
    ...extra
  })
}
for (let i = 0; i < 3; i++) addRig(LightType.GoveeStrip, { hasSegments: true, segmentCount: 10 })
addRig(LightType.GoveeStripWhite)
for (let i = 0; i < 3; i++) addRig(LightType.LifxBulb, { supportedEffects: ['colorloop', 'pulse'] })
for (let i = 0; i < 3; i++) addRig(LightType.GoveeBulb)
for (let i = 0; i < 5; i++) addRig(LightType.GeenioSocket)

const beatSec = 60 / BPM
const timeline: TimelinePoint[] = []
for (let t = 0; t <= DURATION; t += 0.05) {
  const time = round3(t)
  const vol = time < 12.7 || time >= 114 ? 25 : time >= 70 && time < 100 ? 92 : 60
  const beat = Math.abs((time / beatSec) - Math.round(time / beatSec)) < 0.06
  timeline.push({ time, beat, bass: vol, mid: vol, high: vol, volume: vol })
}
const sections = labelSections(timeline, splitSectionsByPhrase(deriveSections(timeline, DURATION), timeline, BPM, DURATION))

// Deterministic 3/4 Carol-like ostinato onsets
const onsets: PulseOnset[] = []
const bar3 = 3 * beatSec
for (let bar = 0; bar * bar3 < DURATION - 1; bar++) {
  const baseT = bar * bar3
  for (const offset of [0, beatSec, 1.5 * beatSec, 2 * beatSec]) {
    const t = round3(baseT + offset)
    if (t < DURATION) onsets.push({ time: t, strength: offset === 0 ? 90 : 70, pitchHz: 440 })
  }
}

const advent = COLOR_THEMES.find(t => t.name === 'Advent')!
const runPlan = (variation: number, density: 'sparse' | 'normal' | 'dense', pulse?: PulseLockSettings) => {
  let id = 0
  return planShowDetailed({
    lights: rig,
    timeline,
    sections,
    bpm: BPM,
    duration: DURATION,
    theme: advent,
    density,
    premade: true,
    variation,
    allowDeviceEffects: false,
    pulseLock: pulse,
    onsets,
    newId: () => `s3_${++id}`
  })
}

// ---------- 3. Per-transport call warning split ----------
{
  const baseShow = runPlan(1, 'sparse')
  const breakdown = estimateCallsByTransport(baseShow.effects, rig, DURATION, undefined, undefined, { groupCalls: true, twoLane: true })
  check('transport split: parts sum exactly to total',
    breakdown.localFast + breakdown.localSlow + breakdown.cloud + breakdown.relay + breakdown.coordinator === breakdown.total,
    JSON.stringify(breakdown))
  check('transport split: has fast, slow, cloud, relay, coordinator buckets',
    breakdown.localFast > 0 && breakdown.localSlow > 0 && breakdown.cloud > 0 && breakdown.relay > 0 && breakdown.coordinator === 2,
    JSON.stringify(breakdown))

  const assessment = evaluateCallEstimateWarning({
    breakdown,
    lights: rig,
    duration: DURATION,
    density: 'sparse',
    paletteLocked: true,
    highCeiling: false
  })
  check('locked show: does NOT falsely warn at ~460 calls (within ~1131 local budget)', !assessment.warn, assessment.warningText)
  check('locked show: splitText includes all 4 transports',
    /local fast \d+/.test(assessment.splitText)
    && /local slow \d+/.test(assessment.splitText)
    && /cloud \d+/.test(assessment.splitText)
    && /relay \d+/.test(assessment.splitText), assessment.splitText)
  check('single source of truth: local limit equals lockedCueBudget',
    assessment.limits.local === lockedCueBudget(DURATION, 'sparse'))
  check('single source of truth: cloud limit uses CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE (10/min/device)',
    assessment.limits.cloud === 3 * (Math.ceil((DURATION / 60) * CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE) + 2))
  check('single source of truth: relay limit uses LOCKED_PLUG_MIN_SECONDS (6 s)',
    assessment.limits.relay === 5 * (Math.floor(DURATION / LOCKED_PLUG_MIN_SECONDS) + 2))

  // I4: single hot cloud entity warns even when total pooled cloud calls stay below cloudLimit
  const perCloudLimit = Math.ceil((DURATION / 60) * CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE) + 2
  // a hand-built breakdown has no call times, so it exercises the per-song-average fallback
  const hotEntityBreakdown: TransportCallBreakdown = {
    ...breakdown,
    cloud: perCloudLimit + 5,
    cloudByEntity: { 'light.rig_8': perCloudLimit + 5 },
    cloudTimesByEntity: undefined,
    total: breakdown.total + 5,
  }
  const hotWarn = evaluateCallEstimateWarning({ breakdown: hotEntityBreakdown, lights: rig, duration: DURATION, density: 'sparse', paletteLocked: true })
  check('I4: single cloud entity over limit warns even when pooled total is under cloudLimit',
    hotWarn.warn && /light\.rig_8/.test(hotWarn.warningText), hotWarn.warningText)

  // I4: strip with musicModeEntityId (and no cloud bulbs) has cloudLimit > 0 so a music-mode call causes no false 0-limit warning
  const musicStripOnly: Light[] = [{ ...rig[0], musicModeEntityId: 'select.strip_0_music_mode' }]
  const musicOnlyAssess = evaluateCallEstimateWarning({
    breakdown: { localFast: 10, localSlow: 0, cloud: 2, relay: 0, coordinator: 0, total: 12, cloudByEntity: { 'select.strip_0_music_mode': 2 } },
    lights: musicStripOnly, duration: DURATION, density: 'sparse', paletteLocked: true,
  })
  check('I4: musicModeEntityId is counted in cloud devices (no false 0-limit warning)',
    !musicOnlyAssess.warn && musicOnlyAssess.limits.cloud === perCloudLimit, JSON.stringify(musicOnlyAssess))

  // Exceeding cloud limit warns specifically about cloud (synthetic breakdown without cloudByEntity)
  const cloudOver: TransportCallBreakdown = { ...breakdown, cloud: assessment.limits.cloud + 10, cloudByEntity: undefined, cloudTimesByEntity: undefined, total: breakdown.total + 10 }
  const cloudWarn = evaluateCallEstimateWarning({ breakdown: cloudOver, lights: rig, duration: DURATION, density: 'sparse', paletteLocked: true })
  check('transport warning: warns when cloud exceeds limit', cloudWarn.warn && /cloud/i.test(cloudWarn.warningText), cloudWarn.warningText)

  // Exceeding relay limit warns specifically about relay
  const relayOver: TransportCallBreakdown = { ...breakdown, relay: assessment.limits.relay + 10, total: breakdown.total + 10 }
  const relayWarn = evaluateCallEstimateWarning({ breakdown: relayOver, lights: rig, duration: DURATION, density: 'sparse', paletteLocked: true })
  check('transport warning: warns when relay exceeds limit', relayWarn.warn && /relay/i.test(relayWarn.warningText), relayWarn.warningText)

  // Exceeding local budget warns specifically about local
  const localOver: TransportCallBreakdown = { ...breakdown, localFast: assessment.limits.local + 50, total: breakdown.total + 50 }
  const localWarn = evaluateCallEstimateWarning({ breakdown: localOver, lights: rig, duration: DURATION, density: 'sparse', paletteLocked: true })
  check('transport warning: warns when local exceeds locked budget', localWarn.warn && /local/i.test(localWarn.warningText), localWarn.warningText)

  // High ceiling raises local limit by PULSE_HIGH_CEILING_MULTIPLIER (1.5x)
  const highAssess = evaluateCallEstimateWarning({ breakdown: localOver, lights: rig, duration: DURATION, density: 'sparse', paletteLocked: true, highCeiling: true })
  check('transport warning: highCeiling uses 1.5x multiplier',
    highAssess.limits.local === Math.round(lockedCueBudget(DURATION, 'sparse') * PULSE_HIGH_CEILING_MULTIPLIER) && !highAssess.warn)

  // Non-locked theme keeps legacy > 300 warning behavior
  const nonLockedWarn = evaluateCallEstimateWarning({ breakdown, lights: rig, duration: DURATION, density: 'sparse', paletteLocked: false })
  check('non-locked theme: warns when total > 300',
    nonLockedWarn.warn && nonLockedWarn.warningText.includes(String(CALL_ESTIMATE_WARNING_THRESHOLD)), nonLockedWarn.warningText)

  // ---- cloud limit over sliding 60 s windows of the generated calls (not a song average) ----
  // A 10-minute song: the old per-song allowance for ONE cloud bulb was ceil(600/60*10)+2 = 102 calls, so a burst of 25
  // calls 2 s apart (25 inside 50 s, 2.5x the published 10 per minute) used to pass.
  const burstBulb: Light = { id: 'burst-bulb', name: 'Burst bulb', type: LightType.GoveeBulb, position: { x: 10, y: 10 }, entityId: 'light.burst_bulb' }
  const burstDuration = 600
  const colourCue = (id: string, light: Light, at: number, i: number): Effect => ({
    id, lightId: light.id, startTime: at, endTime: at + 1.9, type: EffectType.Color,
    parameters: { color: i % 2 === 0 ? { r: 138, g: 43, b: 226 } : { r: 255, g: 215, b: 0 }, brightness: 100 }
  })
  const burstCues = Array.from({ length: 25 }, (_, i) => colourCue(`burst_${i}`, burstBulb, 100 + i * 2, i))
  const burst = estimateCallsByTransport(burstCues, [burstBulb], burstDuration, undefined, undefined, { groupCalls: true })
  const burstTimes = burst.cloudTimesByEntity?.['light.burst_bulb'] ?? []
  check('cloud window: the estimate records when each cloud call happens (from the generated script, in order)',
    burstTimes.length === burst.cloud && burstTimes.length >= 25 && burstTimes.every((t, i) => i === 0 || t >= burstTimes[i - 1]) && burstTimes.includes(100) && burstTimes.includes(148),
    `${burstTimes.length} times, cloud ${burst.cloud}`)
  const burstWorst = maxCallsInWindow(burstTimes)
  check('cloud window: the burst really puts more than 10 calls inside one 60 s window', burstWorst > CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE, `${burstWorst}`)
  const burstInput = { breakdown: burst, lights: [burstBulb], duration: burstDuration, density: 'sparse' as const }
  const averageOnly = evaluateCallEstimateWarning({ ...burstInput, breakdown: { ...burst, cloudTimesByEntity: undefined }, paletteLocked: true })
  check('cloud window: the old average-based test misses this burst (the reviewer\'s case: total under the per-song allowance)',
    !averageOnly.warn && burst.cloud < averageOnly.limits.cloud, `${averageOnly.warningText} (cloud ${burst.cloud} < ${averageOnly.limits.cloud})`)
  for (const paletteLocked of [true, false]) {
    const windowed = evaluateCallEstimateWarning({ ...burstInput, paletteLocked })
    check(`cloud window: the burst warns (${paletteLocked ? 'palette-locked' : 'any other'} theme) and names the entity and the 60 s window`,
      windowed.warn && /light\.burst_bulb/.test(windowed.warningText) && /within 60 s/.test(windowed.warningText) && /10\/min\/device/.test(windowed.warningText), windowed.warningText)
  }
  const twoLaneBurst = estimateCallsByTransport(burstCues, [burstBulb], burstDuration, undefined, undefined, { twoLane: true })
  check('cloud window: the two-lane export gives the same cloud times and the same warning',
    JSON.stringify(twoLaneBurst.cloudTimesByEntity) === JSON.stringify(burst.cloudTimesByEntity)
    && evaluateCallEstimateWarning({ ...burstInput, breakdown: twoLaneBurst, paletteLocked: true }).warn)
  // exactly 10 calls per minute (one every 6 s, plus the start and end turn-off) is within the limit
  const evenCues = Array.from({ length: 12 }, (_, i) => colourCue(`even_${i}`, burstBulb, 30 + i * 30, i))
  const even = estimateCallsByTransport(evenCues, [burstBulb], burstDuration, undefined, undefined, { groupCalls: true })
  check('cloud window: a steady one call per 30 s stays under the limit and does not warn',
    maxCallsInWindow(even.cloudTimesByEntity?.['light.burst_bulb'] ?? []) <= CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE
    && !evaluateCallEstimateWarning({ ...burstInput, breakdown: even, paletteLocked: true }).warn)
  // mutation: if the window check were removed (times dropped) the burst would not warn, so the check above can fail
  check('cloud window: mutation (times dropped, i.e. the average only) hides the burst, which the checks above catch',
    !evaluateCallEstimateWarning({ ...burstInput, breakdown: { ...burst, cloudTimesByEntity: undefined }, paletteLocked: false }).warn)
  // the window helper itself: boundary behaviour (a call exactly 60 s later is outside the window)
  check('cloud window: helper counts [t, t+60): 11 calls spaced 6 s apart are 10 in a window, 10 calls 6.5 s apart are 10, 2 s apart in 60 s are 30',
    maxCallsInWindow(Array.from({ length: 11 }, (_, i) => i * 6)) === 10
    && maxCallsInWindow(Array.from({ length: 10 }, (_, i) => i * 6.5)) === 10
    && maxCallsInWindow(Array.from({ length: 31 }, (_, i) => i * 2)) === 30
    && maxCallsInWindow([]) === 0)
}

// ---------- 4. Shared budget with pulses on/off, determinism, palette-only, no competing strip changes ----------
{
  const pulseAll: PulseLockSettings = { ...DEFAULT_PULSE_LOCK_SETTINGS, enabled: true, scope: 'all' }
  const pulseHigh: PulseLockSettings = { ...pulseAll, highCeiling: true }

  const offSparse = runPlan(1, 'sparse')
  const onSparse = runPlan(1, 'sparse', pulseAll)
  const onNormal = runPlan(1, 'normal', pulseAll)
  const onHigh = runPlan(1, 'sparse', pulseHigh)

  check('shared budget: ceiling scales with density (sparse < normal < dense)',
    pulseCallCeiling(DURATION, 'sparse', false) < pulseCallCeiling(DURATION, 'normal', false)
    && pulseCallCeiling(DURATION, 'normal', false) < pulseCallCeiling(DURATION, 'dense', false))
  check('shared budget: opt-in ceiling is ~1.5x default',
    pulseCallCeiling(DURATION, 'sparse', true) === Math.round(pulseCallCeiling(DURATION, 'sparse', false) * 1.5))
  check('shared budget: base show is NOT collapsed to 285 when pulses turn on',
    (onSparse.pulse?.callsBaseGrouped ?? 0) > 285 && onSparse.pulse!.callsGrouped > 285,
    `base=${onSparse.pulse?.callsBaseGrouped} pulsed=${onSparse.pulse?.callsGrouped}`)
  check('shared budget: pulses on stays under density ceiling and keeps many pulses',
    onSparse.pulse!.callsGrouped <= pulseCallCeiling(DURATION, 'sparse', false)
    && onSparse.pulse!.pulsesKept >= 150,
    `kept=${onSparse.pulse!.pulsesKept} calls=${onSparse.pulse!.callsGrouped}`)
  check('shared budget: Normal density and highCeiling allow at least as many pulses as Sparse',
    onNormal.pulse!.pulsesKept >= onSparse.pulse!.pulsesKept && onHigh.pulse!.pulsesKept >= onSparse.pulse!.pulsesKept)

  // Determinism
  const onSparse2 = runPlan(1, 'sparse', pulseAll)
  check('determinism: two runs with pulses on are deep-equal',
    JSON.stringify(onSparse.effects) === JSON.stringify(onSparse2.effects)
    && JSON.stringify(onSparse.pulse) === JSON.stringify(onSparse2.pulse))

  // Palette-only colours (purple, gold, white)
  const allowedRgb = new Set(['138,43,226', '255,215,0', '255,255,255'])
  const rgbKey = (c: { r: number; g: number; b: number }) => `${c.r},${c.g},${c.b}`
  const badOff = offSparse.effects.filter(e => e.parameters.color && !allowedRgb.has(rgbKey(e.parameters.color)))
  const badOn = onSparse.effects.filter(e => e.parameters.color && !allowedRgb.has(rgbKey(e.parameters.color)))
  check('palette lock: every colour cue is palette-only (pulses off and on)', badOff.length === 0 && badOn.length === 0, `off=${badOff.length} on=${badOn.length}`)

  // Variation 1/2/3 differences
  const v1 = runPlan(1, 'sparse', pulseAll).effects
  const v2 = runPlan(2, 'sparse', pulseAll).effects
  const v3 = runPlan(3, 'sparse', pulseAll).effects
  const flashSig = (eff: Effect[]) => JSON.stringify(eff.filter(e => e.parameters.pulseFlash).map(e => [e.lightId, e.startTime]))
  check('variations: v1, v2, v3 produce distinct pulse patterns',
    flashSig(v1) !== flashSig(v2) && flashSig(v2) !== flashSig(v3) && flashSig(v1) !== flashSig(v3))

  // Pulses never overlap a competing strip change in the same bar/pulse window
  const stripIds = new Set(rig.filter(l => l.type === LightType.GoveeStrip).map(l => l.id))
  let competingChanges = 0
  for (const stripId of stripIds) {
    const stripCues = onSparse.effects.filter(e => e.lightId === stripId).sort((a, b) => a.startTime - b.startTime)
    for (let i = 1; i < stripCues.length; i++) {
      // No overlapping cues on a strip
      if (stripCues[i].startTime < stripCues[i - 1].endTime - 1e-6) competingChanges++
    }
    // Between consecutive pulseFlash cues in the same section (< 1.5 s apart), no non-pulseLock palette base step may intervene
    const flashes = stripCues.filter(e => e.parameters.pulseFlash)
    for (let i = 1; i < flashes.length; i++) {
      const gap = flashes[i].startTime - flashes[i - 1].endTime
      const sameSection = sections.some(
        s => flashes[i - 1].startTime >= s.startTime - 1e-6 && flashes[i].startTime < s.endTime - 1e-6
      )
      if (sameSection && gap > 0 && gap < 1.5) {
        const intruder = stripCues.find(
          c =>
            !c.parameters.pulseLock &&
            c.type === EffectType.Color &&
            !(c.parameters.color && c.parameters.color.r === 255 && c.parameters.color.g === 255 && c.parameters.color.b === 255) &&
            c.startTime >= flashes[i - 1].endTime - 1e-6 &&
            c.startTime < flashes[i].startTime - 1e-6
        )
        if (intruder) {
          competingChanges++
          console.error('  intruder:', stripId, flashes[i - 1].endTime, '->', flashes[i].startTime, intruder.startTime, intruder.endTime, intruder.parameters)
        }
      }
    }
  }
  check('strip precedence: pulses never overlap or compete with base strip steps in the same pulse window', competingChanges === 0, `${competingChanges} conflicts`)

  // Budget priority: calm base waves drop before pulse thinning when over ceiling
  // Sparse + all sections on this rig is over the ceiling on purpose, so the ladder MUST run (an empty list used to pass)
  const steps = onSparse.pulse!.budgetSteps
  const thinningAt = steps.findIndex(step => /^(halved|lowered|dropped|not even)/.test(step))
  check('budget priority: this show needs the ladder, and it starts with the calm base waves',
    steps.length > 0 && steps[0] === 'simplified calm base waves', steps.join('; '))
  check('budget priority: calm and groove base waves simplify before any pulse is thinned (halved, lowered, dropped)',
    steps.includes('simplified calm base waves') && (thinningAt === -1 || steps.indexOf('simplified calm base waves') < thinningAt), steps.join('; '))
  check('budget priority: with the ladder run the pulsed show still fits its ceiling',
    onSparse.pulse!.callsGrouped <= pulseCallCeiling(DURATION, 'sparse', false), `${onSparse.pulse!.callsGrouped}`)
  check('budget priority: a roomier ceiling (Normal density) needs no ladder at all', onNormal.pulse!.budgetSteps.length === 0, onNormal.pulse!.budgetSteps.join('; '))
}

// ---------- 5. Rest cue rendering data ----------
{
  const strip = rig[0]
  const plug = rig.find(l => l.type === LightType.GeenioSocket)!
  const restCue: Effect = { id: 'r1', lightId: strip.id, startTime: 70, endTime: 73, type: EffectType.OnOff, parameters: { state: false } }
  const litCue: Effect = { id: 'c1', lightId: strip.id, startTime: 73, endTime: 75, type: EffectType.Color, parameters: { color: { r: 138, g: 43, b: 226 }, brightness: 100 } }
  const zeroBright: Effect = { id: 'z1', lightId: strip.id, startTime: 75, endTime: 76, type: EffectType.Brightness, parameters: { brightness: 0 } }
  const plugOff: Effect = { id: 'p1', lightId: plug.id, startTime: 0, endTime: 10, type: EffectType.OnOff, parameters: { state: false } }

  check('rest cue: non-switch on_off(false) is a dark rest cue', isDarkRestCue(restCue, strip))
  check('rest cue: non-switch brightness 0 is a dark rest cue', isDarkRestCue(zeroBright, strip))
  check('rest cue: lit colour cue is NOT a dark rest cue', !isDarkRestCue(litCue, strip))
  check('rest cue: smart plug off is NOT a dark rest cue (stays switch styling)', !isDarkRestCue(plugOff, plug))
  // computed from the colour value, so a lighter constant fails: dark (relative luminance under 12%), not the default
  // block blue, and far darker than every palette colour a lit cue can have
  const luminance = (hex: string): number => {
    const channel = (offset: number) => {
      const v = parseInt(hex.slice(offset, offset + 2), 16) / 255
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
    }
    return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5)
  }
  const luminanceOfRgb = (c: { r: number; g: number; b: number }) => luminance(`#${[c.r, c.g, c.b].map(v => v.toString(16).padStart(2, '0')).join('')}`)
  const litColours = runPlan(1, 'sparse').effects
    .filter(e => e.type === EffectType.Color && e.parameters.color && (e.parameters.brightness ?? 100) >= 15)
    .map(e => e.parameters.color!)
  const dimmestPaletteColour = Math.min(...litColours.map(luminanceOfRgb))
  check('rest cue: the block colour is a valid dark hex (luminance under 12%), not the default #667eea blue',
    /^#[0-9a-f]{6}$/i.test(DARK_REST_BLOCK_COLOR) && luminance(DARK_REST_BLOCK_COLOR) < 0.12 && luminance('#667eea') > 0.2, `${luminance(DARK_REST_BLOCK_COLOR).toFixed(3)}`)
  check('rest cue: the block is darker than every lit colour cue of a planned show, so a rest never reads as a lit cue',
    litColours.length > 50 && luminance(DARK_REST_BLOCK_COLOR) < dimmestPaletteColour, `${luminance(DARK_REST_BLOCK_COLOR).toFixed(3)} vs dimmest palette ${dimmestPaletteColour.toFixed(3)}`)
  check('rest cue: the hatch is a repeating two-stop gradient of translucent stripes (it overlays the dark block, never replaces it)',
    /^repeating-linear-gradient\(/.test(DARK_REST_HATCH) && (DARK_REST_HATCH.match(/rgba\(/g) ?? []).length === 2, DARK_REST_HATCH)

  const offShow = runPlan(1, 'sparse').effects
  const byId = new Map(rig.map(l => [l.id, l]))
  const restCues = offShow.filter(e => isDarkRestCue(e, byId.get(e.lightId)))
  check('rest cue: locked show with peak sections emits dark rest cues', restCues.length > 0, `${restCues.length} rest cues`)
}

// ---------- 6. "In show": the lights are part of the stale snapshot, stale cues of an excluded light are hidden everywhere ----------
{
  const settingsFor = (lights: Light[], patch: Partial<PlanSettingsSnapshot> = {}) =>
    normalizePlanSettings({
      showKey: 'Carol|1336|152', themeName: 'Advent', density: 'sparse', premade: true, variation: 1,
      allowDeviceEffects: false, sceneAllowlist: [], pulseLock: DEFAULT_PULSE_LOCK_SETTINGS,
      lightsInShow: showLightRefs(lights), ...patch,
    })
  const generated = settingsFor(rig)
  check('lights stale: the same lights in the show are not stale', arePlanSettingsEqual(generated, settingsFor(rig)) && diffPlanSettings(generated, settingsFor([...rig].reverse())).length === 0)

  // toggling one light off, and back on
  const rig2Off = rig.map(l => (l.id === 'rig-2' ? { ...l, inShow: false } : l))
  const offDiffs = diffPlanSettings(generated, settingsFor(rig2Off))
  check('lights stale: switching a light out of the show makes the snapshot stale', !arePlanSettingsEqual(generated, settingsFor(rig2Off)), offDiffs.join(' | '))
  check('lights stale: the diff names "lights in show" and lists the light that changed', offDiffs.length === 1 && offDiffs[0] === 'lights in show (Rig 2 off)', offDiffs.join(' | '))
  check('lights stale: switching it back on clears the stale state', arePlanSettingsEqual(generated, settingsFor(rig.map(l => ({ ...l })))))
  const fromOff = settingsFor(rig2Off)
  check('lights stale: a generation made while the light was out goes stale when it is switched on', diffPlanSettings(fromOff, settingsFor(rig)).join('|') === 'lights in show (Rig 2 on)')

  // several lights, a new light, a deleted light, a rename
  const two = rig.map(l => (l.id === 'rig-2' || l.id === 'rig-9' ? { ...l, inShow: false } : l))
  check('lights stale: several changed lights are all listed', diffPlanSettings(generated, settingsFor(two))[0] === 'lights in show (Rig 2 off, Rig 9 off)')
  const many = rig.map(l => (['rig-1', 'rig-2', 'rig-3', 'rig-4', 'rig-5', 'rig-6'].includes(l.id) ? { ...l, inShow: false } : l))
  check('lights stale: a long list is cut with "+N more"', diffPlanSettings(generated, settingsFor(many))[0] === 'lights in show (Rig 1 off, Rig 2 off, Rig 3 off, Rig 4 off, +2 more)', diffPlanSettings(generated, settingsFor(many)).join('|'))
  const withNew: Light[] = [...rig, { id: 'rig-new', name: 'New bulb', type: LightType.LifxBulb, position: { x: 1, y: 1 }, entityId: 'light.new' }]
  check('lights stale: a light added to the show is listed as on', diffPlanSettings(generated, settingsFor(withNew))[0] === 'lights in show (New bulb on)')
  check('lights stale: a deleted light is listed as off', diffPlanSettings(generated, settingsFor(rig.slice(1)))[0] === 'lights in show (Rig 1 off)')
  check('lights stale: renaming a light alone is not stale', arePlanSettingsEqual(generated, settingsFor(rig.map(l => (l.id === 'rig-3' ? { ...l, name: 'Renamed' } : l)))))
  check('lights stale: an excluded light that is added excluded is not stale', arePlanSettingsEqual(generated, settingsFor([...rig, { ...withNew[withNew.length - 1], inShow: false }])))

  // it combines with the other settings, and an old snapshot never goes stale because of the lights
  const both = diffPlanSettings(generated, settingsFor(rig2Off, { density: 'normal' }))
  check('lights stale: density and lights both show in the changed list', both.length === 2 && both[0] === 'density' && both[1].startsWith('lights in show'), both.join('|'))
  const legacy = normalizePlanSettings({ ...generated, lightsInShow: undefined })
  check('lights stale: a snapshot saved before the switch (no lights recorded) is not stale for the lights', !('lightsInShow' in legacy) && arePlanSettingsEqual(legacy, settingsFor(rig2Off)) && arePlanSettingsEqual(settingsFor(rig2Off), legacy))

  // saved with the show: round trip, junk dropped
  const snap = sanitizeGeneratedShowSnapshot({
    settings: { ...generated, lightsInShow: [...generated.lightsInShow!, { id: 5 }, null, 'x', { id: 'rig-1', name: 'dup' }, { id: 'rig-77' }] },
    effectCount: 3, callCount: 4, pulsesKept: 0, timelineHash: '0123456789abcdef',
  })
  check('lights stale: the lights survive the snapshot sanitizer, junk and duplicates dropped',
    !!snap && snap.settings.lightsInShow!.length === rig.length + 1 && snap.settings.lightsInShow!.filter(l => l.id === 'rig-1').length === 1 && snap.settings.lightsInShow!.some(l => l.id === 'rig-77' && l.name === ''))
  check('lights stale: a non-array lightsInShow is "not recorded"', !('lightsInShow' in normalizePlanSettings({ ...generated, lightsInShow: 'all' as unknown as never })))

  // mutation: the same check on a snapshot that forgot the lights must not see the toggle (so the real check can fail)
  check('lights stale: mutation (snapshot without lights) hides the toggle, which the checks above would catch',
    arePlanSettingsEqual(generated, normalizePlanSettings({ ...settingsFor(rig2Off), lightsInShow: undefined })))

  // hidden cues
  const cue = (id: string, lightId: string, start: number): Effect => ({ id, lightId, startTime: start, endTime: start + 1, type: EffectType.Color, parameters: { color: { r: 138, g: 43, b: 226 }, brightness: 100 } })
  const stored = [cue('a', 'rig-1', 0), cue('b', 'rig-2', 1), cue('c', 'rig-2', 2), cue('d', 'rig-3', 3), cue('e', 'gone', 4)]
  const part = partitionShowCues(stored, rig2Off)
  check('hidden cues: cues of the excluded light are split off, the rest keep their order',
    part.inShow.map(e => e.id).join() === 'a,d,e' && part.hidden.map(e => e.id).join() === 'b,c' && part.hiddenByLight.get('rig-2') === 2 && part.hiddenByLight.size === 1)
  check('hidden cues: a cue of a light that no longer exists is not judged (kept)', part.inShow.some(e => e.id === 'e'))
  check('hidden cues: with every light in the show nothing is hidden and the input is untouched',
    partitionShowCues(stored, rig).hidden.length === 0 && cuesInShow(stored, rig).length === stored.length && stored.length === 5)
  check('hidden cues: switching the light back on brings its cues back (nothing was deleted)', cuesInShow(stored, rig).length === 5 && stored.some(e => e.id === 'b'))
  check('hidden cues: the effect count shown in Step 3 is the in-show count', cuesInShow(stored, rig2Off).length === 3)
  check('hidden cues: the row text says "not in show (stale cues hidden)" only when stale cues exist',
    notInShowLabel(2) === 'not in show (stale cues hidden)' && notInShowLabel(0) === 'not in show' && /2 stale cues hidden/.test(notInShowLaneText(2)) && /1 stale cue hidden/.test(notInShowLaneText(1)) && /^No cues/.test(notInShowLaneText(0)))

  // the call estimate and the preview read the same helper: stale cues change neither the estimate nor the playing show
  const planned = runPlan(1, 'sparse').effects
  const strip = rig[1]
  const stripOff = rig.map(l => (l.id === strip.id ? { ...l, inShow: false } : l))
  const stripCues = planned.filter(e => e.lightId === strip.id)
  const callsOf = (effects: Effect[], lights: Light[]) => estimateCallsByTransport(cuesInShow(effects, lights), lights, DURATION, undefined, undefined, { groupCalls: true }).total
  check('hidden cues: fixture has cues for the strip we exclude', stripCues.length > 0, `${stripCues.length}`)
  check('hidden cues: estimate through the helper excludes the stale cues, and equals the estimate of a rig that never had them',
    callsOf(planned, stripOff) === callsOf(planned.filter(e => e.lightId !== strip.id), stripOff) && callsOf(planned, stripOff) < callsOf(planned, rig))
  const at = stripCues[Math.floor(stripCues.length / 2)].startTime
  const playing = (effects: Effect[], lights: Light[]) => cuesInShow(effects, lights).filter(e => e.startTime <= at && e.endTime >= at)
  check('hidden cues: the preview (effects at a time) skips the excluded light and still plays the others',
    playing(planned, rig).some(e => e.lightId === strip.id) && !playing(planned, stripOff).some(e => e.lightId === strip.id) && playing(planned, stripOff).length > 0)
  check('hidden cues: mutation (helper bypassed) is caught: the raw count differs from the in-show count',
    planned.length > cuesInShow(planned, stripOff).length && planned.length - cuesInShow(planned, stripOff).length === stripCues.length)

  // labels
  check('3D hover: "not in show" for an excluded light, plain label otherwise, both named when a fixture shares lights',
    hoverLabelWithShowState('Garage roof', [{ name: 'A', inShow: false }]) === 'Garage roof: not in show' &&
    hoverLabelWithShowState('Garage roof', [{ name: 'A' }]) === 'Garage roof' && hoverLabelWithShowState('Garage roof', []) === 'Garage roof' &&
    hoverLabelWithShowState('Tree', [{ name: 'A' }, { name: 'B', inShow: false }]) === 'Tree (B: not in show)')
  check('pulse group: "N of M" counts only lights in the show', pulseGroupCountText(3, rig) === `3 of ${rig.length}` && pulseGroupCountText(3, rig2Off) === `3 of ${rig.length - 1}` && pulseGroupCountText(1, many) === `1 of ${rig.length - 6}`)
  check('pulse group: mutation (all lights counted) is caught', pulseGroupCountText(3, rig2Off) !== `3 of ${rig2Off.length}`)

  // the app really reads these helpers (the stores and components cannot be bundled here, so read their source)
  const read = (file: string) => fs.readFileSync(path.resolve(process.cwd(), file), 'utf8')
  const store = read('src/stores/timelineStore.ts')
  const editor = read('src/components/TimelineEditor.vue')
  const style = read('src/components/ShowStyleControls.vue')
  // BEHAVIOUR through the real builder both the store getter and the generation use (`planSettingsFor`)
  const songA = songKeyFor({ duration: DURATION, bpm: BPM, timeline })
  const controls = { songKey: songA, themeName: 'Advent', density: 'sparse' as const, premade: true, variation: 1, allowDeviceEffects: false, pulseLock: DEFAULT_PULSE_LOCK_SETTINGS, sceneAllowlist: [] as string[] }
  const nowAll = planSettingsFor({ ...controls, lights: rig })
  check('settings builder: records exactly the lights that are in the show (sorted by id) and the song key',
    nowAll.showKey === songA && JSON.stringify(nowAll.lightsInShow) === JSON.stringify(showLightRefs(rig)) && nowAll.lightsInShow!.length === rig.length)
  check('settings builder: a light switched out of the show goes stale through the same builder the store uses',
    diffPlanSettings(nowAll, planSettingsFor({ ...controls, lights: rig2Off })).join('|') === 'lights in show (Rig 2 off)')
  check('settings builder: the same controls and lights give an identical snapshot every time (deterministic)',
    JSON.stringify(planSettingsFor({ ...controls, lights: rig })) === JSON.stringify(planSettingsFor({ ...controls, lights: [...rig].reverse() })))
  check('wiring (source text, stores cannot be bundled): the store builds the stale-check settings and the generation settings with planSettingsFor, from the analysis song key',
    (store.match(/planSettingsFor\(\{/g) ?? []).length === 2 && (store.match(/songKey: audioStore\.songKey/g) ?? []).length === 2 && !/audioFile\??\.name/.test(store.slice(store.indexOf('currentPlanSettings()'), store.indexOf('currentPlanSettings()') + 900)))
  check('wiring (source text): the Step 3 editor has no second snapshot builder; it reads the store getters',
    /timelineStore\.changedSettingsList/.test(editor) && /timelineStore\.isSettingsStale/.test(editor) && !/normalizePlanSettings|currentControlsSnapshot|analysisLabel \|\| audioStore/.test(editor))
  check('wiring (source text; behaviour is asserted by the checks above): estimates, recommended export mode and preview use the cue helper, not the raw effect list',
    /estimateLaneCalls\(cuesInShow\(state\.effects/.test(store) && /estimateServiceCalls\(this\.showEffects/.test(store) && /estimateCallsByTransport\(\s*this\.showEffects/.test(store) &&
    /effectsAtTime[\s\S]*?cuesInShow\(state\.effects, useLightsStore\(\)\.lights\)/.test(store) && !/estimate(LaneCalls|ServiceCalls|CallsByTransport)\(\s*(this|state)\.effects/.test(store))
  check('wiring (source text; behaviour is asserted by the checks above): Step 3 shows the in-show effect count and the hidden-stale count, and the row text', /timelineStore\.showEffects\.length\s*\}\}<\/strong> effects generated/.test(editor) && /staleHiddenCues\.total/.test(editor) && /notInShowLabel\(timelineStore\.staleHiddenCues\.byLight/.test(editor))
  check('wiring (source text; behaviour is asserted by the checks above): the pulse group count uses the in-show count', /pulseGroupCountText\(participantCount, lightsStore\.lights\)/.test(style) && !/of \{\{ lightsStore\.lights\.length \}\}/.test(style))
}

// ---------- 7. upload -> generate -> save -> reload -> rename: the show must not look stale ----------
{
  // The designer on upload: the audio file name is the label, the analysis is fresh. It is saved verbatim in the show
  // (IndexedDB structured clone = a JSON round trip here), then reloaded WITHOUT the audio file and with the show's
  // name as label. Everything below runs the real helpers the app uses: songKeyFor / planSettingsFor (store getter and
  // generation), normalizeShow (the loader's sanitizer), restoreGeneratedSnapshot (what setLastGenerated applies).
  const analysis = { duration: 133.047, bpm: 151.6, timeline, sections: [] as never[] }
  const uploadKey = songKeyFor(analysis)
  const theme = 'Advent'
  const savedAllowlist = ['Candlelight', 'Aurora-A']
  const controlsAtUpload = {
    songKey: uploadKey, themeName: theme, density: 'sparse' as const, premade: true, variation: 2, allowDeviceEffects: false,
    pulseLock: { ...DEFAULT_PULSE_LOCK_SETTINGS, enabled: true, scope: 'all' as const }, sceneAllowlist: savedAllowlist
  }
  // generate (with the Step 3 controls) from the upload-like state
  const plannedAtUpload = planShowDetailed({
    lights: rig, timeline, sections, bpm: BPM, duration: DURATION, theme: advent, density: 'sparse', premade: true, variation: 2,
    allowDeviceEffects: false, pulseLock: controlsAtUpload.pulseLock, onsets, newId: (() => { let n = 0; return () => `up_${++n}` })()
  })
  const generatedSnapshot: GeneratedShowSnapshot = {
    settings: planSettingsFor({ ...controlsAtUpload, lights: rig }),
    effectCount: plannedAtUpload.effects.length, callCount: 0, pulsesKept: plannedAtUpload.pulse?.pulsesKept ?? 0,
    timelineHash: computeTimelineHash(plannedAtUpload.effects, [])
  }
  const uploadStale = diffPlanSettings(generatedSnapshot.settings, planSettingsFor({ ...controlsAtUpload, lights: rig }))
  check('reload: right after Generate the settings are not stale', uploadStale.length === 0, uploadStale.join('|'))

  // save: the saved show (name = file base name), as JSON; rename it; reload through the real sanitizer
  const buildSaved = (name: string) => JSON.parse(JSON.stringify({
    id: 'show_carol', name, updatedAt: new Date().toISOString(), audioFileName: 'Carol of the Bells.mp3',
    duration: analysis.duration, bpm: analysis.bpm, analysisResult: analysis, lights: rig, effects: plannedAtUpload.effects, globalEffects: [],
    lastGenerated: generatedSnapshot
  }))
  const reloadAs = (name: string, storedSnapshot: unknown = generatedSnapshot) => {
    const raw = buildSaved(name)
    raw.lastGenerated = JSON.parse(JSON.stringify(storedSnapshot))
    const safe = normalizeShow(raw) // what loadShowIntoDesigner runs first
    const restored = restoreGeneratedSnapshot(safe.lastGenerated, safe.analysisResult) // what setLastGenerated stores
    const allowlists = restored ? withThemeAllowlist({}, restored.settings.themeName, restored.settings.sceneAllowlist) : {}
    const nowControls = {
      ...controlsAtUpload, ...(restored ? { density: restored.settings.density, premade: restored.settings.premade, variation: restored.settings.variation, allowDeviceEffects: restored.settings.allowDeviceEffects, pulseLock: restored.settings.pulseLock } : {}),
      songKey: songKeyFor(safe.analysisResult), sceneAllowlist: allowlists[theme] ?? []
    }
    return { safe, restored, now: planSettingsFor({ ...nowControls, lights: safe.lights }) }
  }
  const reloaded = reloadAs('Carol of the Bells')
  check('reload: the analysis is stored verbatim, so the song key after reload equals the one at upload',
    songKeyFor(reloaded.safe.analysisResult) === uploadKey && reloaded.restored?.settings.showKey === uploadKey, `${songKeyFor(reloaded.safe.analysisResult)} vs ${uploadKey}`)
  check('reload: the reloaded show is NOT stale (no audio file, saved name as label)',
    !!reloaded.restored && arePlanSettingsEqual(reloaded.restored.settings, reloaded.now), diffPlanSettings(reloaded.restored!.settings, reloaded.now).join('|'))
  const renamed = reloadAs('Carol (renamed, second take)')
  check('reload: renaming the show does not make it stale (the name is not part of the song key)',
    !!renamed.restored && arePlanSettingsEqual(renamed.restored.settings, renamed.now) && renamed.safe.name === 'Carol (renamed, second take)')
  check('reload: the timeline survives the sanitizer unchanged, so the hand-edit check stays quiet (every planner parameter is kept, including the build-up tag)',
    !hasTimelineHandEdits(reloaded.safe.effects, reloaded.safe.globalEffects, reloaded.restored!),
    `${reloaded.safe.effects.length} of ${plannedAtUpload.effects.length} cues; hash ${computeTimelineHash(reloaded.safe.effects, [])} vs ${generatedSnapshot.timelineHash}`)
  check('reload: the loader keeps the planner\'s build-up tag (parameters.buildUp) through the sanitizer',
    plannedAtUpload.effects.some(e => e.parameters.buildUp === true) && reloaded.safe.effects.filter(e => e.parameters.buildUp === true).length === plannedAtUpload.effects.filter(e => e.parameters.buildUp === true).length)

  // a show saved by an older designer stored a name-based key ("Carol of the Bells.mp3|1330|152"): loading rewrites it
  const legacyStored = { ...generatedSnapshot, settings: { ...generatedSnapshot.settings, showKey: 'Carol of the Bells.mp3|1330|152' } }
  const legacy = reloadAs('Carol of the Bells', legacyStored)
  check('reload: a show saved with the old name-based song key is not stale after loading (the key is rewritten to the current one)',
    !!legacy.restored && legacy.restored.settings.showKey === uploadKey && arePlanSettingsEqual(legacy.restored.settings, legacy.now))
  // mutation: without the rewrite the same show IS stale on "song" (this is the bug the reviewer found)
  const withoutRewrite = sanitizeGeneratedShowSnapshot(JSON.parse(JSON.stringify(legacyStored)))!
  check('reload: mutation (no song-key rewrite on load) is stale on "song", so the checks above can fail',
    diffPlanSettings(withoutRewrite.settings, legacy.now).join('|') === 'song')
  check('reload: the song key is built from the analysis only: it differs for another length, tempo or timeline, never for a name',
    songKeyFor({ ...analysis, duration: 140 }) !== uploadKey && songKeyFor({ ...analysis, bpm: 120 }) !== uploadKey
    && songKeyFor({ ...analysis, timeline: timeline.slice(0, 100) }) !== uploadKey && songKeyFor(null) === '' && songKeyFor(analysis) === uploadKey)
  check('reload: a snapshot that is not valid is dropped, not restored', restoreGeneratedSnapshot({ settings: {}, timelineHash: 'zz' }, analysis) === undefined && restoreGeneratedSnapshot(null, analysis) === undefined)

  // a REAL settings change after reload still goes stale
  const staleCases: Array<[string, Partial<typeof controlsAtUpload>, string]> = [
    ['density', { density: 'normal' }, 'density'],
    ['variation', { variation: 3 }, 'variation'],
    ['theme', { themeName: 'Christmas Tree' }, 'theme'],
    ['device effects', { allowDeviceEffects: true }, 'device effects'],
    ['pulse lock', { pulseLock: { ...DEFAULT_PULSE_LOCK_SETTINGS, enabled: false } }, 'pulse lock'],
    ['allowed scenes', { sceneAllowlist: ['Twinkle'] }, 'allowed scenes'],
    ['a different song', { songKey: songKeyFor({ ...analysis, duration: 201.2 }) }, 'song']
  ]
  for (const [label, change, expected] of staleCases) {
    const diffs = diffPlanSettings(reloaded.restored!.settings, planSettingsFor({ ...reloaded.now ? { ...controlsAtUpload, ...change } : controlsAtUpload, lights: reloaded.safe.lights }))
    check(`reload: after reload, changing ${label} still goes stale ("${expected}")`, diffs.includes(expected), diffs.join('|'))
  }
  check('reload: after reload, switching a light out of the show still goes stale',
    diffPlanSettings(reloaded.restored!.settings, planSettingsFor({ ...controlsAtUpload, lights: reloaded.safe.lights.map(l => (l.id === 'rig-4' ? { ...l, inShow: false } : l)) })).join('|') === 'lights in show (Rig 4 off)')

  // the scene allowlist the show was generated with is restored for its theme (in memory), and only that theme's entry changes
  const browserLists = sanitizeSceneAllowlists({ Advent: ['Twinkle'], 'Christmas Tree': ['Snowflake'] })
  const restoredLists = withThemeAllowlist(browserLists, theme, reloaded.restored!.settings.sceneAllowlist)
  check('reload: the scene allowlist of the show replaces this browser\'s list for its theme and leaves other themes alone',
    JSON.stringify(restoredLists[theme].map(s => s.toLowerCase()).sort()) === JSON.stringify(savedAllowlist.map(s => s.toLowerCase()).sort())
    && restoredLists['Christmas Tree']?.join() === 'Snowflake' && browserLists[theme].join() === 'Twinkle')
  check('reload: with the allowlist restored the show is not stale; with the browser\'s own list (no restore) it would be "allowed scenes"',
    arePlanSettingsEqual(reloaded.restored!.settings, planSettingsFor({ ...controlsAtUpload, sceneAllowlist: restoredLists[theme], lights: rig }))
    && diffPlanSettings(reloaded.restored!.settings, planSettingsFor({ ...controlsAtUpload, sceneAllowlist: browserLists[theme], lights: rig })).includes('allowed scenes'))
  check('reload: a show generated with no allowed scenes clears the theme\'s entry in memory',
    !(theme in withThemeAllowlist(browserLists, theme, [])) && withThemeAllowlist(browserLists, theme, []) ['Christmas Tree']?.join() === 'Snowflake')

  // the scene list offered for the allowlist only counts strips that are in the show
  const sceneRig: Light[] = [
    { ...rig[0], supportedEffects: ['Twinkle', 'Candlelight'] },
    { ...rig[1], supportedEffects: ['Snowflake', 'Aurora'], inShow: false }
  ]
  const offered = sceneNamesForStrips(showLights(sceneRig).filter(l => l.type === LightType.GoveeStrip))
  check('scene allowlist: strips that are not in the show offer no scenes (the show never touches them)',
    offered.includes('Twinkle') && !offered.includes('Snowflake') && !offered.includes('Aurora')
    && sceneNamesForStrips(sceneRig.filter(l => l.type === LightType.GoveeStrip)).includes('Snowflake'), offered.join(','))

  // canonical JSON of the timeline hash: key order and code-point order, never locale
  check('hash: parameter key order does not change the timeline hash, a changed value does',
    computeTimelineHash([{ id: 'x', lightId: 'l', startTime: 0, endTime: 1, type: EffectType.Color, parameters: { brightness: 50, color: { r: 1, g: 2, b: 3 }, buildUp: true } }])
    === computeTimelineHash([{ id: 'y', lightId: 'l', startTime: 0, endTime: 1, type: EffectType.Color, parameters: { buildUp: true, color: { b: 3, g: 2, r: 1 }, brightness: 50 } }])
    && computeTimelineHash([{ id: 'x', lightId: 'l', startTime: 0, endTime: 1, type: EffectType.Color, parameters: { brightness: 51 } }])
    !== computeTimelineHash([{ id: 'x', lightId: 'l', startTime: 0, endTime: 1, type: EffectType.Color, parameters: { brightness: 50 } }]))
  check('hash: keys sort by code point (upper case before lower case, not locale order)',
    compareByCodePoint('B', 'a') < 0 && 'B'.localeCompare('a') > 0 && compareByCodePoint('a', 'B') > 0 && compareByCodePoint('abc', 'abd') < 0
    && compareByCodePoint('ab', 'abc') < 0 && compareByCodePoint('x', 'x') === 0 && compareByCodePoint('\u{1F600}', '\uFFFF') > 0)
  const allKeys = [...new Set(plannedAtUpload.effects.flatMap(e => Object.keys(e.parameters)))]
  check('hash: for every parameter key a planned show uses, code-point order equals the old locale order (so stored hashes do not change)',
    allKeys.length > 5 && JSON.stringify([...allKeys].sort(compareByCodePoint)) === JSON.stringify([...allKeys].sort((a, b) => a.localeCompare(b))), allKeys.join(','))

  // exporter panel: output goes stale when what it was made from changes
  const sigAt = (lights: Light[], effects: Effect[], themeName = theme) => exportSourceSignature(lights, effects, [], themeName)
  const baseSig = sigAt(rig, plannedAtUpload.effects)
  check('export stale: unchanged lights, cues and theme give the same signature',
    baseSig === sigAt(rig.map(l => ({ ...l })), plannedAtUpload.effects.map(e => ({ ...e, id: `other_${e.id}` }))))
  check('export stale: switching a light out of the show changes the signature', baseSig !== sigAt(rig.map(l => (l.id === 'rig-3' ? { ...l, inShow: false } : l)), plannedAtUpload.effects))
  check('export stale: editing, adding or deleting a cue changes it',
    baseSig !== sigAt(rig, plannedAtUpload.effects.slice(1)) && baseSig !== sigAt(rig, plannedAtUpload.effects.map((e, i) => (i === 0 ? { ...e, startTime: e.startTime + 0.5 } : e))))
  check('export stale: renaming a light, changing its entity or the theme changes it',
    baseSig !== sigAt(rig.map(l => (l.id === 'rig-3' ? { ...l, name: 'Other' } : l)), plannedAtUpload.effects)
    && baseSig !== sigAt(rig.map(l => (l.id === 'rig-3' ? { ...l, entityId: 'light.other' } : l)), plannedAtUpload.effects)
    && baseSig !== sigAt(rig, plannedAtUpload.effects, 'Christmas Tree'))
}

console.log(`step3 checks: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
