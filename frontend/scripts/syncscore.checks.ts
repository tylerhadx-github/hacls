/**
 * Headless checks for the sync score (`src/services/showSyncScore.ts`). Run with `yarn check:syncscore`. No audio, no
 * network, no Home Assistant, no hardware: it scores synthetic shows in memory. `Math.random` throws.
 *
 * What it proves: a show that flashes exactly on the onsets scores a hit rate near 100% with a high lift over the shuffled
 * baseline; a show of the same cue count at random times has a lift near 0; a show shifted by 300 ms fails the 60 ms window
 * and passes with a 400 ms latency allowance for its transport (and not with an allowance for a different transport); a
 * dense show has a high raw hit rate and no lift; onsets inside a rest block are ignored (and counted again when the rest
 * block is switched off); dark-gap, burstiness, hue-count and calls-per-transport cases; lights switched out of the show
 * are ignored; results are deterministic; the reference tool's plain-JS core gives the same numbers. Mutation proofs
 * run the same acceptance predicate on shows that must be rejected (shifted, random, silent, metronome) and on a copy
 * of the good show with the latency window removed.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  alignmentAgainstBaseline, allDarkSpans, beatTimesFromTimeline, burstiness, changeFreeGaps, cueTransport, describeBusiest,
  extractLightChanges, isFullSpectrumCue, isOnsetLike, latencyAllowanceForLights, scoreShowSync, showMoments,
  TRANSPORT_CALL_CEILING, TRANSPORT_CALL_CEILING_PER_LIGHT,
  type SyncChange, type SyncScoreCue, type SyncScoreLight, type SyncScoreOnset, type SyncScoreOptions, type SyncScoreResult,
} from '../src/services/showSyncScore'
import { CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE } from '../src/services/sceneChoreographer'
import { EffectType, LightType } from '../src/types/models'
// plain JavaScript module of the reference tool (no types; scripts are not type-checked)
import * as refCore from '../../tools/reference-analyzer/lib/syncscore.mjs'
import * as scoreArgs from '../../tools/reference-analyzer/lib/args.mjs'

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) passed++
  else {
    failed++
    console.error(`FAIL ${name}${detail ? `: ${detail}` : ''}`)
  }
}
const near = (a: number, b: number, tol: number) => Math.abs(a - b) <= tol

Math.random = () => { throw new Error('Math.random must not be used') }

const mulberry32 = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

// ---------- fixtures ----------
const DURATION = 120
const lights: SyncScoreLight[] = [
  { id: 'strip', type: LightType.GoveeStrip },
  { id: 'lamp', type: LightType.LifxBulb },
  { id: 'cloud', type: LightType.GoveeBulb },
  { id: 'plug', type: LightType.GeenioSocket },
  // a strip with a Govee cloud scene entity (its scene cues are cloud API calls) and one with a cloud music-mode select
  { id: 'scenestrip', type: LightType.GoveeStrip, entityId: 'light.h6176_strip', sceneEntityId: 'light.h6176_strip_scenes' },
  { id: 'musicstrip', type: LightType.GoveeStrip, entityId: 'light.h6159_strip', musicModeEntityId: 'select.h6159_music_mode' },
]

/** Irregular onsets: gaps 0.45-1.55 s (never 0.24-0.36 s apart), strengths 20-100. */
function makeOnsets(seed: number, duration = DURATION): SyncScoreOnset[] {
  const rnd = mulberry32(seed)
  const out: SyncScoreOnset[] = []
  for (let t = 1; ; t += 0.45 + rnd() * 1.1) {
    if (t >= duration - 0.5) break
    out.push({ time: Math.round(t * 1000) / 1000, strength: 20 + Math.round(rnd() * 80) })
  }
  return out
}
const onsets = makeOnsets(7)

const cue = (lightId: string, startTime: number, parameters: SyncScoreCue['parameters'], type: EffectType = EffectType.Color): SyncScoreCue => ({
  lightId, startTime, endTime: startTime + 0.1, type, parameters,
})
const RED = { r: 255, g: 0, b: 0 }
const GREEN = { r: 0, g: 255, b: 0 }
const BLUE = { r: 0, g: 0, b: 255 }
const WHITE = { r: 255, g: 255, b: 255 }

/** A flash (full brightness) at each time and its release 0.12 s later (a fall, not scored against the music). */
function flashes(lightId: string, times: readonly number[], color = RED): SyncScoreCue[] {
  const out: SyncScoreCue[] = []
  for (const t of times) {
    out.push(cue(lightId, t, { color, brightness: 100 }), cue(lightId, t + 0.12, { color, brightness: 30 }))
  }
  return out
}

const score = (cues: SyncScoreCue[], extra: Partial<{ onsets: SyncScoreOnset[]; beats: number[]; duration: number; sections: { startTime: number; endTime: number; label?: string }[]; options: SyncScoreOptions; lights: SyncScoreLight[] }> = {}) =>
  scoreShowSync({ cues, lights: extra.lights ?? lights, onsets: extra.onsets ?? onsets, beats: extra.beats, duration: extra.duration ?? DURATION, sections: extra.sections, options: extra.options })

/** A strip that changes every 0.05 s (brightness 20, 60, 100, repeating: two rises in three cues): a window of 60 ms is always covered. */
const flicker = (): SyncScoreCue[] => {
  const out: SyncScoreCue[] = []
  for (let i = 0, t = 0.2; t < DURATION - 0.3; i++, t = 0.2 + i * 0.05) out.push(cue('strip', t, { color: RED, brightness: [20, 60, 100][i % 3] }))
  return out
}

const onsetTimes = onsets.map(o => o.time)
const onOnsets = flashes('strip', onsetTimes)
const rndTimes = (n: number, seed: number) => {
  const rnd = mulberry32(seed)
  return Array.from({ length: n }, () => 0.5 + rnd() * (DURATION - 1)).sort((a, b) => a - b)
}
const randomShow = flashes('strip', rndTimes(onsets.length, 99))
const shifted = (cues: SyncScoreCue[], by: number): SyncScoreCue[] => cues.map(c => ({ ...c, startTime: c.startTime + by, endTime: (c.endTime ?? c.startTime) + by }))

/** The acceptance predicate: what "reacts to the music" means. Mutation proofs run it on shows that must fail it. */
const reactsToMusic = (r: SyncScoreResult) => r.hit.rate >= 0.9 && r.hit.liftNorm >= 0.8 && r.precision.liftNorm >= 0.8 && r.reactivity >= 60

// ---------- 1. on the onsets ----------
{
  const r = score(onOnsets)
  check('exact flashes: hit rate near 100%', r.hit.rate >= 0.99, `hit ${r.hit.rate}`)
  check('exact flashes: precision near 100%', r.precision.rate >= 0.99, `precision ${r.precision.rate}`)
  check('exact flashes: high lift over the shuffled baseline', r.hit.lift >= 0.4 && r.hit.liftNorm >= 0.9, `lift ${r.hit.lift} norm ${r.hit.liftNorm}`)
  check('exact flashes: baseline is well below the hit rate', r.hit.baseline < 0.5, `baseline ${r.hit.baseline}`)
  check('exact flashes: accepted by the predicate', reactsToMusic(r), `reactivity ${r.reactivity}`)
  check('exact flashes: onset-like changes are the rises only (falls are releases)', r.counts.onsetLikeChanges === onsetTimes.length, `${r.counts.onsetLikeChanges} vs ${onsetTimes.length}`)
  check('exact flashes: verdict names the lift', r.verdicts.some(v => /locked to the music/.test(v)) && r.verdicts.some(v => /well above chance/.test(v)), r.verdicts.join(' | '))
}

// ---------- 2. random cues ----------
{
  const r = score(randomShow)
  check('random cues: hit lift near 0', Math.abs(r.hit.lift) <= 0.15 && r.hit.liftNorm <= 0.25, `lift ${r.hit.lift} norm ${r.hit.liftNorm}`)
  check('random cues: precision lift near 0', Math.abs(r.precision.lift) <= 0.15, `lift ${r.precision.lift}`)
  check('random cues: not accepted', !reactsToMusic(r), `reactivity ${r.reactivity}`)
  const good = score(onOnsets)
  check('random cues: reactivity far below the exact show', good.reactivity - r.reactivity >= 30, `${good.reactivity} vs ${r.reactivity}`)
  check('random cues: verdict says chance', r.verdicts.some(v => /no better than chance|barely above chance/.test(v)), r.verdicts.join(' | '))
}

// ---------- 3. a 300 ms shift, latency allowance per transport ----------
{
  const late = shifted(onOnsets, 0.3)
  const strict = score(late)
  check('300 ms late fails the 60 ms window', strict.hit.rate <= 0.1 && !reactsToMusic(strict), `hit ${strict.hit.rate}`)
  const allowed = score(late, { options: { latencyAllowanceSec: { local_lan: 0.4 } } })
  check('300 ms late passes with a 400 ms allowance on its transport', allowed.hit.rate >= 0.98 && allowed.precision.rate >= 0.98, `hit ${allowed.hit.rate} precision ${allowed.precision.rate}`)
  check('allowance keeps a real lift over the (now wider) baseline', allowed.hit.lift >= 0.2, `lift ${allowed.hit.lift} baseline ${allowed.hit.baseline}`)
  // reason: the count is of in-show lights that have changes (only the strip has cues here); it used to count every light of the rig (2)
  check('allowance is counted in the result (in-show lights with changes only)', allowed.tolerance.latencyAllowedLights === 1 && near(allowed.tolerance.maxHalfWidthSec, 0.46, 1e-9), JSON.stringify(allowed.tolerance))
  const withHiddenLamp = score([...late, ...shifted(flashes('lamp', onsetTimes.slice(0, 20)), 0.3)], { options: { latencyAllowanceSec: { local_lan: 0.4 } }, lights: lights.map(l => (l.id === 'lamp' ? { ...l, inShow: false } : l)) })
  check('a light switched out of the show does not count toward the allowance', withHiddenLamp.tolerance.latencyAllowedLights === 1, JSON.stringify(withHiddenLamp.tolerance))
  check('the hit verdict qualifies "within N ms" when an allowance applies', /within 60 ms \(up to 460 ms for lights with a latency allowance\)/.test(allowed.verdicts.join(' | ')) && !/up to/.test(strict.verdicts.join(' | ')), allowed.verdicts[1] ?? '')
  const wrongTransport = score(late, { options: { latencyAllowanceSec: { cloud_iot: 0.4 } } })
  check('an allowance for another transport does not help', wrongTransport.hit.rate <= 0.1, `hit ${wrongTransport.hit.rate}`)
  const byLight = score(late, { options: { latencyAllowanceByLight: { strip: 0.4 } } })
  check('per-light allowance passes too', byLight.hit.rate >= 0.98, `hit ${byLight.hit.rate}`)
  const number = score(late, { options: { latencyAllowanceSec: 0.4 } })
  check('a single number applies to every light', number.hit.rate >= 0.98, `hit ${number.hit.rate}`)
  const rig = latencyAllowanceForLights([
    { id: 'a', type: LightType.GoveeStrip, entityId: 'light.h6159' }, { id: 'b', type: LightType.LifxBulb, entityId: 'light.lifx_1' },
  ], 0.36)
  check('slow lights (LIFX) get the allowance, LAN strips do not', rig.a === 0 && rig.b === 0.36, JSON.stringify(rig))
  const early = score(shifted(onOnsets, -0.3), { options: { latencyAllowanceSec: 0.4 } })
  check('the window is symmetric (300 ms early passes with the allowance)', early.hit.rate >= 0.98, `hit ${early.hit.rate}`)
  const shiftedOnCloud = score(late.map(c => ({ ...c, lightId: 'cloud' })), { options: { latencyAllowanceSec: { local_lan: 0.4 } } })
  check('the allowance is per transport: the same shift on a cloud light still fails', shiftedOnCloud.hit.rate <= 0.1, `hit ${shiftedOnCloud.hit.rate}`)
}

// ---------- 4. density: raw hit rate vs lift ----------
{
  const dense: SyncScoreCue[] = []
  dense.push(...flicker())
  const r = score(dense)
  check('a show that flickers constantly hits nearly every onset', r.hit.rate >= 0.95, `hit ${r.hit.rate}`)
  check('...but has no lift (the baseline is as high)', r.hit.lift <= 0.05 && r.hit.liftNorm <= 0.2, `lift ${r.hit.lift} norm ${r.hit.liftNorm}`)
  check('...and is not accepted', !reactsToMusic(r), `reactivity ${r.reactivity}`)
}

// ---------- 5. rest blocks ----------
{
  // lights go dark at 40 s and come back at 55 s; onsets in between must not count as misses
  const kept = onsetTimes.filter(t => t < 40 || t >= 55)
  const cues = [...flashes('strip', kept), cue('strip', 39.5, { state: false }, EffectType.OnOff)]
  const auto = score(cues)
  const inRest = onsets.filter(o => o.time >= 39.5 && o.time < 55).length
  check('rest: the rest block is found from the cues', auto.counts.restBlocks.some(b => b.start <= 40 && b.end >= 55), JSON.stringify(auto.counts.restBlocks))
  check('rest: onsets inside it are ignored, not missed', auto.counts.onsetsIgnoredInRest >= inRest - 2 && auto.hit.rate >= 0.97, `hit ${auto.hit.rate} ignored ${auto.counts.onsetsIgnoredInRest} inRest ${inRest}`)
  const noRests = score(cues, { options: { restBlocks: [] } })
  check('rest: with rests switched off those onsets are misses', noRests.hit.rate <= auto.hit.rate - 0.1, `${noRests.hit.rate} vs ${auto.hit.rate}`)
  check('rest: explicit rest blocks are honoured', score(cues, { options: { restBlocks: [{ start: 0, end: DURATION }] } }).counts.onsetsScored === 0)
  check('rest: nothing to score gives a plain verdict, not NaN', score(cues, { options: { restBlocks: [{ start: 0, end: DURATION }] } }).verdicts.some(v => /no onsets to judge/.test(v)))
}

// ---------- 6. dark gaps ----------
{
  const burst = (from: number) => Array.from({ length: 40 }, (_, k) => from + k * 0.25)
  const edges = flashes('strip', [...burst(0.5), ...burst(110.5)])
  const r = score(edges)
  check('dark gap: a show with changes only at the edges is mostly dead air', r.gaps.darkGapPct >= 75 && r.gaps.darkGapPct <= 90, `${r.gaps.darkGapPct}`)
  check('dark gap: the longest gap is the middle', r.gaps.longestGapSec >= 100, `${r.gaps.longestGapSec}`)
  check('dark gap: the verdict calls it dead air', r.verdicts.some(v => /dead air/.test(v)))
  check('dark gap: liveness drops to 0 at 50% dead air or more', r.components.liveness === 0, `${r.components.liveness}`)
  const busy: SyncScoreCue[] = []
  for (let t = 0.25; t < DURATION; t += 0.25) busy.push(cue('strip', t, { color: RED, brightness: Math.round(t / 0.25) % 2 ? 100 : 50 }))
  check('dark gap: a show changing every 0.25 s has none', score(busy).gaps.darkGapShare === 0 && score(busy).components.liveness === 1)
  const lit = score([cue('strip', 0, { color: RED, brightness: 100 })])
  check('dark gap: a light that stays lit is static (a gap) but not all-dark', lit.gaps.darkGapPct >= 99 && lit.gaps.allDarkShare === 0, `${lit.gaps.darkGapPct} ${lit.gaps.allDarkShare}`)
  const dark = score([])
  check('dark gap: no cues is 100% gap and 100% dark', dark.gaps.darkGapPct === 100 && dark.gaps.allDarkShare === 1)
  const animated = score([cue('strip', 0, { color: RED, brightness: 100 }, EffectType.Colorloop)].map(c => ({ ...c, endTime: DURATION })))
  check('dark gap: a running effect is not static', animated.gaps.darkGapShare === 0, `${animated.gaps.darkGapShare}`)
  const a = allDarkSpans([{ start: 10, end: 20 }, { start: 15, end: 30 }], 60, 1.5)
  check('all-dark spans: lit spans are merged, the rest is dark', near(a.share, 40 / 60, 1e-9) && a.spans.length === 2, JSON.stringify(a))
  const g = changeFreeGaps([{ start: 1, end: 1 }, { start: 1.2, end: 1.2 }, { start: 3, end: 3 }], 5, 0.4)
  check('gaps: 0.2 s is not a gap; 0-1, 1.2-3 and 3-5 are', near(g.share, (1 + 1.8 + 2) / 5, 1e-9) && g.count === 3, JSON.stringify(g))
}

// ---------- 7. burstiness ----------
{
  const metronome: number[] = []
  for (let t = 0.25; t < DURATION; t += 0.5) metronome.push(t)
  check('burstiness: a metronome has CV near 0', burstiness(metronome, DURATION, 0.5).cv < 0.05)
  const clustered: number[] = []
  for (let t = 1; t < DURATION; t += 6) for (let k = 0; k < 6; k++) clustered.push(t + k * 0.12)
  check('burstiness: clusters and holds have CV above 1', burstiness(clustered, DURATION, 0.5).cv > 1)
  check('burstiness: moments merge changes within 50 ms', showMoments([1, 1.02, 1.04, 1.2, 1.26], 0.05).length === 3)
  const metro = score(flashes('strip', metronome.map(t => t * 1)))
  check('burstiness: the verdict calls a metronome a metronome', metro.verdicts.some(v => /metronome/.test(v)), `${metro.burstiness.cv} ${metro.verdicts.join('|')}`)
  check('burstiness: contrast credit is low for a metronome and full for clusters', metro.components.contrast < 0.2 && score(flashes('strip', clustered)).components.contrast === 1, `${metro.components.contrast}`)
}

// ---------- 8. hue counts ----------
{
  const sections = [{ startTime: 0, endTime: 60, label: 'verse' }, { startTime: 60, endTime: 120, label: 'chorus' }]
  const cues = [
    cue('strip', 1, { color: RED, brightness: 100 }), cue('strip', 5, { color: GREEN, brightness: 100 }), cue('strip', 9, { color: BLUE, brightness: 100 }),
    cue('strip', 61, { color: RED, brightness: 100 }), cue('strip', 65, { color: { r: 255, g: 40, b: 0 }, brightness: 60 }), cue('strip', 70, { color: WHITE, brightness: 100 }),
  ]
  const r = score(cues, { sections })
  check('hues: red, green, blue is 3', r.hues.sections[0].hues === 3 && !r.hues.sections[0].white, JSON.stringify(r.hues.sections[0]))
  check('hues: two reds and a white is 1 hue plus white', r.hues.sections[1].hues === 1 && r.hues.sections[1].white, JSON.stringify(r.hues.sections[1]))
  const rainbow = score([cue('strip', 1, { brightness: 100 }, EffectType.Rainbow)], { sections })
  check('hues: a rainbow effect counts as the full 8', rainbow.hues.sections[0].hues === 8 && rainbow.verdicts.some(v => /more than 4 hues/.test(v)), JSON.stringify(rainbow.hues.sections[0]))
  check('hues: sections without cues have 0 and are left out of the mean', score([], { sections }).hues.max === 0)
}

// ---------- 9. calls per transport ----------
{
  const every = (id: string, gap: number, from = 0.5, make: (t: number, n: number) => SyncScoreCue = (t, n) => cue(id, t, { color: RED, brightness: n % 2 ? 100 : 40 })) => {
    const out: SyncScoreCue[] = []
    let n = 0
    for (let t = from; t < DURATION; t += gap, n++) out.push(make(t, n))
    return out
  }
  const byT = (r: SyncScoreResult, t: string) => r.transports.find(x => x.transport === t)!
  const burst = (id: string, n: number, gap: number, from = 10) => Array.from({ length: n }, (_, i) => cue(id, from + i * gap, { color: RED, brightness: i % 2 ? 100 : 40 }))

  check('calls: the cloud ceiling is limits.md\'s 10 calls per 60 s per device (not 0.5/s)', TRANSPORT_CALL_CEILING.cloud_iot.calls === CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE && CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE === 10 && TRANSPORT_CALL_CEILING.cloud_iot.windowSec === 60)
  check('calls: LAN is 20 per second, relay 2 per second', TRANSPORT_CALL_CEILING.local_lan.calls === 20 && TRANSPORT_CALL_CEILING.local_lan.windowSec === 1 && TRANSPORT_CALL_CEILING.relay_switch.calls === 2 && TRANSPORT_CALL_CEILING.relay_switch.windowSec === 1)

  // reason: cloud every 6.5 s is 9.2 calls per minute, under the 10 per 60 s window
  const ok = score([...every('cloud', 6.5), ...every('plug', 0.5), ...every('strip', 0.1)])
  check('calls: cloud every 6.5 s (9 per minute), relay every 0.5 s and a strip at 10/s are within their ceilings', ok.transports.every(t => !t.over), JSON.stringify(ok.transports))
  // reason: cloud every 5 s is 12 per minute; the old per-second ceiling (0.5/s) wrongly passed every 2 s (30 per minute) as ok
  const bad = score([...every('cloud', 5), ...every('plug', 0.25), ...every('strip', 0.03)])
  check('calls: cloud every 5 s (12 per minute) is over', byT(bad, 'cloud_iot').over && byT(bad, 'cloud_iot').peakInWindow >= 11 && byT(bad, 'cloud_iot').windowSec === 60, JSON.stringify(byT(bad, 'cloud_iot')))
  // reason: this passed under the old 0.5/s ceiling; at 30 calls a minute it breaks limits.md
  check('calls: cloud every 2 s (30 per minute) is over (it passed under the old 0.5/s ceiling)', byT(score(every('cloud', 2)), 'cloud_iot').over)
  // reason: the window is a sliding minute: 10 calls in a burst are allowed, an 11th inside the same minute is not
  check('calls: 10 cloud calls inside a minute are within the ceiling', !byT(score(burst('cloud', 10, 0.2)), 'cloud_iot').over)
  check('calls: an 11th cloud call inside the same minute is over', byT(score(burst('cloud', 11, 0.2)), 'cloud_iot').over)
  check('calls: 11 cloud calls spread over two minutes are within the ceiling', !byT(score([...burst('cloud', 6, 0.2, 10), ...burst('cloud', 5, 0.2, 80)]), 'cloud_iot').over)
  check('calls: relay every 0.25 s is over', byT(bad, 'relay_switch').over)
  check('calls: a strip at 33/s is over the LAN ceiling', byT(bad, 'local_lan').over && byT(bad, 'local_lan').ceilingPerLightPerSec === TRANSPORT_CALL_CEILING_PER_LIGHT.local_lan)
  check('calls: each over transport costs 10 points', bad.components.ceilingPenalty === 30 && ok.components.ceilingPenalty === 0, `${bad.components.ceilingPenalty}`)
  check('calls: the verdict names the transport and states the cloud window', bad.verdicts.some(v => /cloud_iot: one light peaks at \d+ per 60 s of 10 per 60 s/.test(v)), bad.verdicts.join(' | '))
  check('calls: totals are per transport', byT(ok, 'cloud_iot').calls === every('cloud', 6.5).length && byT(ok, 'cloud_iot').lights === 1)
  check('calls: describeBusiest says per-second for LAN and per-window for the cloud', /^\d+\.\d\/s of 20\.0\/s$/.test(describeBusiest(byT(ok, 'local_lan'))) && describeBusiest(byT(bad, 'cloud_iot')).endsWith('of 10 per 60 s'))

  // routing: the exporter sends scene cues to a strip's sceneEntityId and music-mode cues to its musicModeEntityId (cloud API calls)
  const scene = (id: string, t: number) => cue(id, t, { nativeEffectName: 'Aurora', brightness: 100 }, EffectType.Color)
  const music = (id: string, t: number) => cue(id, t, { goveeMusicMode: 'Rhythm' })
  const sceneStrip = lights.find(l => l.id === 'scenestrip')!
  const musicStrip = lights.find(l => l.id === 'musicstrip')!
  const plainStrip = lights.find(l => l.id === 'strip')!
  check('route: a scene cue on a strip with a sceneEntityId travels on the cloud', cueTransport(scene('scenestrip', 1), sceneStrip) === 'cloud_iot')
  check('route: a scene cue on a strip without one stays local', cueTransport(scene('strip', 1), plainStrip) === 'local_lan')
  check('route: a music-mode cue on a strip with a musicModeEntityId travels on the cloud', cueTransport(music('musicstrip', 1), musicStrip) === 'cloud_iot')
  check('route: a music-mode cue on a strip without one stays local', cueTransport(music('strip', 1), plainStrip) === 'local_lan')
  check('route: a solid colour on a scene strip stays local', cueTransport(cue('scenestrip', 1, { color: RED, brightness: 80 }), sceneStrip) === 'local_lan')
  check('route: a lifx effect with a native name is not a scene cue', cueTransport(cue('scenestrip', 1, { nativeEffectName: 'Aurora', lifxEffect: 'morph' }), sceneStrip) === 'local_lan')
  check('route: a cue of an unknown light is local', cueTransport(scene('ghost', 1), undefined) === 'local_lan')
  const sceneOver = score(every('scenestrip', 5, 0.5, (t, n) => (n % 3 === 2 ? cue('scenestrip', t, { color: RED, brightness: 90 }) : scene('scenestrip', t + 0.0))))
  check('route: scene cues of a cloud-scene strip count under cloud_iot, solid cues under local_lan', byT(sceneOver, 'cloud_iot').calls > 0 && byT(sceneOver, 'local_lan').calls > 0 && byT(sceneOver, 'cloud_iot').calls + byT(sceneOver, 'local_lan').calls === every('scenestrip', 5).length, JSON.stringify(sceneOver.transports))
  const sceneEvery5 = score(every('scenestrip', 5, 0.5, (t) => scene('scenestrip', t)))
  check('route: a scene every 5 s on a cloud-scene strip is over the cloud ceiling and has no local calls', byT(sceneEvery5, 'cloud_iot').over && !sceneEvery5.transports.some(t => t.transport === 'local_lan'), JSON.stringify(sceneEvery5.transports))
  const sceneOkay = score(every('scenestrip', 6.5, 0.5, (t) => scene('scenestrip', t)))
  check('route: a scene every 6.5 s is within the cloud ceiling', !byT(sceneOkay, 'cloud_iot').over)
  const sceneLocal = score(every('strip', 5, 0.5, (t) => scene('strip', t)))
  check('route: the same scenes on a local strip are local calls, within the LAN ceiling', !sceneLocal.transports.some(t => t.transport === 'cloud_iot') && !byT(sceneLocal, 'local_lan').over)
  const musicEvery5 = score(every('musicstrip', 5, 0.5, (t) => music('musicstrip', t)))
  check('route: music-mode changes every 5 s on a cloud music strip are over the cloud ceiling', byT(musicEvery5, 'cloud_iot').over)

  // the latency allowance follows the transport a cue travels on: a scene cue 0.3 s after each onset
  const sceneLate = shifted(onsetTimes.map(t => scene('scenestrip', t)), 0.3)
  const late = (spec: SyncScoreOptions['latencyAllowanceSec']) => score(sceneLate, { options: { latencyAllowanceSec: spec } }).hit.rate
  check('route: a 0.4 s cloud allowance covers late scene cues on a cloud-scene strip', late({ cloud_iot: 0.4 }) > 0.9, `${late({ cloud_iot: 0.4 })}`)
  check('route: a 0.4 s local allowance does not (the cue travels on the cloud)', late({ local_lan: 0.4 }) < 0.3, `${late({ local_lan: 0.4 })}`)
  check('route: no allowance does not either', late(undefined) < 0.3)
}
// ---------- 10. in-show filter, determinism, inputs ----------
{
  const withHidden = score(onOnsets, { lights: lights.map(l => (l.id === 'strip' ? { ...l, inShow: false } : l)) })
  check('in show: cues of a light switched out of the show are ignored', withHidden.counts.cues === 0 && withHidden.counts.changes === 0)
  const outside = [cue('strip', -2, { color: RED, brightness: 100 }), cue('strip', DURATION + 3, { color: RED, brightness: 100 }), cue('plug', DURATION + 1, { color: RED, brightness: 100 }), cue('strip', 5, { color: RED, brightness: 100 })]
  const inRange = score(outside)
  check('cues outside [0, duration) are excluded from counts.cues and from the call counts', inRange.counts.cues === 1 && inRange.transports.length === 1 && inRange.transports[0].calls === 1 && !inRange.transports.some(t => t.transport === 'relay_switch'), JSON.stringify([inRange.counts.cues, inRange.transports]))
  const a = JSON.stringify(score(onOnsets, { beats: [1, 2, 3] }))
  const b = JSON.stringify(score(onOnsets, { beats: [1, 2, 3] }))
  check('deterministic: the same input gives the same result', a === b)
  check('seed: a different seed moves the baseline only slightly', Math.abs(score(randomShow, { options: { seed: 5 } }).hit.baseline - score(randomShow).hit.baseline) < 0.05)
  check('empty input does not throw', score([], { onsets: [], duration: 0 }).reactivity === 0)
  check('onsets outside the song are dropped', score(onOnsets, { onsets: [...onsets, { time: DURATION + 5, strength: 100 }] }).counts.onsets === onsets.length)
  const beatsOnly = score(flashes('strip', [10, 20, 30, 40]), { onsets: [], beats: [10, 20, 30, 40] })
  check('precision counts beats as references', beatsOnly.precision.rate === 1, `${beatsOnly.precision.rate}`)
  check('beat flags become beats', beatTimesFromTimeline([{ time: 1, beat: true }, { time: 1.05, beat: true }, { time: 1.5, beat: true }, { time: 2, beat: false }]).join() === '1,1.5')
  const ex = extractLightChanges([cue('strip', 1, { color: RED, brightness: 100 }), cue('strip', 2, { color: RED, brightness: 95 }), cue('strip', 3, { color: GREEN, brightness: 95 }), cue('strip', 4, { color: GREEN, brightness: 50 }), cue('strip', 5, { state: false }, EffectType.OnOff)], lights, 10)
  check('changes: on, no-change (5-point step), colour, fall, off', ex.changes.map(c => c.kind).join() === 'on,colour,fall,off', ex.changes.map(c => c.kind).join())
}

// ---------- 11. mutation proofs ----------
{
  const good = score(onOnsets)
  check('mutation: the exact show passes the predicate (control)', reactsToMusic(good))
  check('mutation: shifted 300 ms is rejected', !reactsToMusic(score(shifted(onOnsets, 0.3))))
  check('mutation: shifted 150 ms is rejected', !reactsToMusic(score(shifted(onOnsets, 0.15))))
  check('mutation: random cues are rejected', !reactsToMusic(score(randomShow)))
  check('mutation: a silent show is rejected', !reactsToMusic(score([])))
  check('mutation: a constant flicker is rejected', !reactsToMusic(score(flicker())))
  // the latency window is what rescues the shifted show: removing it (allowance 0) must flip the verdict back
  const late = shifted(onOnsets, 0.3)
  check('mutation: removing the latency window rejects the allowed show', reactsToMusic(score(late, { options: { latencyAllowanceSec: 0.4 } })) && !reactsToMusic(score(late, { options: { latencyAllowanceSec: 0 } })))
  // tolerance mutation: a 0 ms window turns even the exact show into a miss only if the onsets are not on the cue times to the ms
  const jitter = onOnsets.map(c => ({ ...c, startTime: c.startTime + 0.02 }))
  check('mutation: a 20 ms jitter passes at 60 ms and fails at 10 ms', reactsToMusic(score(jitter)) && !reactsToMusic(score(jitter, { options: { toleranceSec: 0.01 } })))
  // baseline mutation: scoring without the shuffled baseline would rate the flicker as a hit; the lift must be what rejects it
  const flickerScore = score(flicker())
  check('mutation: the raw hit rate alone would accept the flicker; the lift rejects it', flickerScore.hit.rate >= 0.9 && flickerScore.hit.liftNorm < 0.2)
}

// ---------- 12. direct alignment function ----------
{
  const changes = onsetTimes.map(t => ({ time: t, lightId: 'x', kind: 'rise' as const, halfWidth: 0.06 }))
  const r = alignmentAgainstBaseline({ changes, onsets, beats: [], duration: DURATION, rests: [] }, 50, 3)
  check('alignment: exact changes hit all onsets', r.hit.rate === 1 && r.precision.rate === 1 && r.scored === onsets.length)
  const zeroStrength = alignmentAgainstBaseline({ changes, onsets: onsets.map(o => ({ ...o, strength: 0 })), beats: [], duration: DURATION, rests: [] }, 10, 3)
  check('alignment: all-zero strengths fall back to a plain count', zeroStrength.hit.rate === 1)
  const weighted = alignmentAgainstBaseline({
    changes: [{ time: 10, lightId: 'x', kind: 'rise', halfWidth: 0.06 }],
    onsets: [{ time: 10, strength: 90 }, { time: 50, strength: 10 }], beats: [], duration: 100, rests: [],
  }, 10, 1)
  check('alignment: the hit rate is strength-weighted (90 of 100)', near(weighted.hit.rate, 0.9, 1e-9) && near(weighted.hit.unweightedRate, 0.5, 1e-9), `${weighted.hit.rate}`)
}

// ---------- 13. the reference tool's plain-JS core gives the same numbers ----------
const TOL = 0.06
type RefKind = SyncChange['kind']
type RefChange = { time: number; kind: RefKind }
/** TS and plain-JS scores of the same change list (the TS side gets what scoreShowSync hands the aligner: onset-like, in-song changes). */
function bothScores(changes: RefChange[], extra: { beats?: number[]; rests?: { start: number; end: number }[]; latency?: number; shuffles?: number; seed?: number; onsets?: SyncScoreOnset[] } = {}) {
  const half = TOL + Math.max(0, extra.latency ?? 0)
  const tsChanges = changes
    .filter(c => isOnsetLike(c.kind) && c.time >= 0 && c.time < DURATION)
    .map(c => ({ time: c.time, lightId: 'x', kind: c.kind, halfWidth: half }))
    .sort((p, q) => p.time - q.time)
  const input = { changes: tsChanges, onsets: extra.onsets ?? onsets, beats: extra.beats ?? [], duration: DURATION, rests: extra.rests ?? [] }
  const ts = alignmentAgainstBaseline(input, extra.shuffles ?? 40, extra.seed ?? 4)
  const js = refCore.scoreChangeStream({
    changes, onsets: extra.onsets ?? onsets, beats: extra.beats ?? [], duration: DURATION, restBlocks: extra.rests ?? [],
    toleranceSec: TOL, latencyAllowanceSec: extra.latency ?? 0, baselineShuffles: extra.shuffles ?? 40, seed: extra.seed ?? 4,
  })
  return { ts, js, tsCount: tsChanges.length }
}
const same = (name: string, ts: ReturnType<typeof bothScores>['ts'], js: ReturnType<typeof bothScores>['js']) => {
  const e = 1e-12
  const hit = near(ts.hit.rate, js.hit.rate, e) && near(ts.hit.baseline, js.hit.baseline, e) && near(ts.hit.lift, js.hit.lift, e) && near(ts.hit.liftNorm, js.hit.liftNorm, e) && near(ts.hit.unweightedRate, js.hit.unweightedRate, e)
  const prec = near(ts.precision.rate, js.precision.rate, e) && near(ts.precision.baseline, js.precision.baseline, e) && near(ts.precision.lift, js.precision.lift, e) && near(ts.precision.liftNorm, js.precision.liftNorm, e)
  check(`parity ${name}: hit rate, baseline, lift, liftNorm and unweighted rate match`, hit, `${JSON.stringify(ts.hit)} / ${JSON.stringify(js.hit)}`)
  check(`parity ${name}: precision rate, baseline, lift and liftNorm match`, prec, `${JSON.stringify(ts.precision)} / ${JSON.stringify(js.precision)}`)
}
{
  const changes: RefChange[] = onsetTimes.map((t, i) => ({ time: t + (i % 5) * 0.012, kind: 'rise' as const }))
  const { ts, js } = bothScores(changes, { rests: [{ start: 30, end: 36 }] })
  same('rises', ts, js)
  const moments = showMoments(changes.map(c => c.time), 0.05)
  check('parity: burstiness and dark gaps match', near(burstiness(moments, DURATION, 0.5).cv, js.burstiness.cv, 1e-12) && near(changeFreeGaps(moments.map(t => ({ start: t, end: t })), DURATION, 0.4).share, js.gaps.darkGapShare, 1e-12))

  // kinds: falls and offs are releases (not onset-like) in both; their times sit exactly on onsets, so counting them would raise the hit rate
  const kindsOf = ['on', 'rise', 'colour', 'effect', 'fall', 'off'] as const
  check('parity: isOnsetLike agrees for every kind (fall and off are releases)', kindsOf.every(k => isOnsetLike(k) === refCore.isOnsetLike(k)) && !refCore.isOnsetLike('fall') && !refCore.isOnsetLike('off') && ['on', 'rise', 'colour', 'effect'].every(k => refCore.isOnsetLike(k)))
  const mixed: RefChange[] = []
  onsets.forEach((o, i) => {
    if (i % 3 === 0) mixed.push({ time: o.time, kind: 'fall' })
    else if (i % 3 === 1) mixed.push({ time: o.time + 0.01, kind: 'colour' })
    else mixed.push({ time: o.time + 0.5, kind: 'rise' })
    if (i % 7 === 0) mixed.push({ time: o.time + 0.02, kind: 'off' })
  })
  const m = bothScores(mixed)
  same('fall/off kinds', m.ts, m.js)
  check('parity: only onset-like changes are counted by the plain-JS scorer', m.js.counts.onsetLikeChanges === m.tsCount && m.js.counts.changes === mixed.length && m.tsCount < mixed.length, `${m.js.counts.onsetLikeChanges} vs ${m.tsCount} of ${mixed.length}`)
  const colourOnly = bothScores(mixed.filter(c => c.kind === 'colour'))
  check('kinds: falls and offs on the onsets do not raise the hit rate (colour alone hits about a third)', m.js.hit.rate < 0.45 && m.js.hit.rate - colourOnly.js.hit.rate < 0.08, `${m.js.hit.rate} vs ${colourOnly.js.hit.rate}`)
  check('kinds: a change with no kind is a rise', refCore.scoreChangeStream({ changes: [{ time: onsets[0].time }], onsets: [onsets[0]], duration: DURATION }).counts.onsetLikeChanges === 1)

  // beats: refs are onsets plus beats, both shifted together in the baseline
  const beatGrid = Array.from({ length: Math.floor(DURATION / 0.61) - 1 }, (_, i) => 0.37 + i * 0.61)
  const onBeats: RefChange[] = beatGrid.map(t => ({ time: t + 0.01, kind: 'rise' as const }))
  const withBeats = bothScores(onBeats, { beats: beatGrid })
  same('beats', withBeats.ts, withBeats.js)
  const noBeats = bothScores(onBeats)
  check('beats: changes on the beats are precise only when the beats are given', withBeats.js.precision.rate > 0.97 && noBeats.js.precision.rate < 0.6 && withBeats.ts.precision.rate > 0.97 && noBeats.ts.precision.rate < 0.6, `${withBeats.js.precision.rate} vs ${noBeats.js.precision.rate}`)
  check('beats: the baseline shifts the beats with the onsets (chance stays below the real precision)', withBeats.js.precision.baseline < 0.7 && withBeats.ts.precision.baseline < 0.7 && withBeats.js.precision.lift > 0.3 && withBeats.ts.precision.lift > 0.3, `${withBeats.js.precision.baseline}/${withBeats.ts.precision.baseline}`)
  const outsideBeats = bothScores(onBeats, { beats: [...beatGrid, -3, DURATION + 4] })
  check('beats: beats outside the song are dropped', near(outsideBeats.js.precision.rate, withBeats.js.precision.rate, 1e-12))

  // headroom: when chance already hits 90% or more, lift is not normalised
  const dense: RefChange[] = []
  for (let t = 0.05; t < DURATION; t += 0.13) dense.push({ time: t, kind: 'rise' })
  for (const o of onsets) dense.push({ time: o.time, kind: 'rise' })
  const d = bothScores(dense, { shuffles: 60 })
  same('dense show (headroom below the minimum)', d.ts, d.js)
  check('liftNorm: a hit rate of 100% over a chance of 90% or more is 0, not 1 (MIN_HEADROOM)', d.js.hit.baseline >= 0.9 && d.js.hit.lift > 0.02 && d.js.hit.liftNorm === 0 && d.ts.hit.liftNorm === 0, JSON.stringify(d.js.hit))
  check('liftNorm: with room above chance it is lift divided by headroom', near(withBeats.js.precision.liftNorm, withBeats.js.precision.lift / (1 - withBeats.js.precision.baseline), 1e-12))

  // latency allowance: the plain-JS scorer widens every window by it, like the halfWidth the TS side gives each change
  const lateChanges: RefChange[] = onsetTimes.map(t => ({ time: t + 0.25, kind: 'rise' as const }))
  const strictLate = bothScores(lateChanges)
  const allowedLate = bothScores(lateChanges, { latency: 0.3 })
  same('latency allowance', allowedLate.ts, allowedLate.js)
  check('latency: a 0.3 s allowance covers changes 0.25 s late in the plain-JS scorer, none is a miss', allowedLate.js.hit.rate > 0.95 && strictLate.js.hit.rate < 0.1 && near(allowedLate.js.halfWidthSec, 0.36, 1e-12) && near(strictLate.js.halfWidthSec, 0.06, 1e-12), `${allowedLate.js.hit.rate} vs ${strictLate.js.hit.rate}`)
  check('latency: a negative allowance is ignored', near(bothScores(lateChanges, { latency: -1 }).js.halfWidthSec, 0.06, 1e-12))
  check('latency: an explicit per-change halfWidth wins', refCore.scoreChangeStream({ changes: [{ time: onsets[0].time + 0.2, halfWidth: 0.25 }], onsets: [onsets[0]], duration: DURATION }).hit.rate === 1)

  // duration clamp and filter [0, duration): the same changes the TS module keeps
  const edge: RefChange[] = [{ time: -0.5, kind: 'rise' }, { time: 0, kind: 'rise' }, { time: DURATION - 0.001, kind: 'rise' }, { time: DURATION, kind: 'rise' }, { time: DURATION + 1, kind: 'rise' }, { time: Number.NaN, kind: 'rise' }]
  const jsEdge = refCore.scoreChangeStream({ changes: edge, onsets, duration: DURATION, baselineShuffles: 5 })
  const tsEdge = score([cue('strip', -0.5, { color: RED, brightness: 100 }), cue('strip', 0, { color: RED, brightness: 100 }), cue('lamp', DURATION - 0.001, { color: RED, brightness: 100 }), cue('lamp', DURATION, { color: RED, brightness: 100 }), cue('plug', DURATION + 1, { color: RED, brightness: 100 })])
  check('duration filter: changes outside [0, duration) are dropped like the TS module', jsEdge.counts.changes === 2 && tsEdge.counts.changes === 2, `${jsEdge.counts.changes} vs ${tsEdge.counts.changes}`)
  for (const bad of [-5, 0, Number.NaN, Number.POSITIVE_INFINITY * -1]) {
    const r = refCore.scoreChangeStream({ changes: [{ time: 1, kind: 'rise' }], onsets, duration: bad, baselineShuffles: 5 })
    check(`duration ${bad}: clamped to 0, nothing scored, no NaN`, r.counts.changes === 0 && r.counts.onsets === 0 && Number.isFinite(r.hit.rate) && Number.isFinite(r.burstiness.cv) && r.gaps.darkGapShare === 0, JSON.stringify(r.counts))
  }
}

// ---------- 14. extractLightChanges: colour vs fall, effects, interruption, full spectrum ----------
{
  const extract = (cues: SyncScoreCue[], options: SyncScoreOptions = {}) => extractLightChanges(cues, lights, DURATION, options)
  const kindsOfCues = (cues: SyncScoreCue[], options: SyncScoreOptions = {}) => extract(cues, options).changes.map(c => c.kind).join(',')
  const solid = (id: string, t: number, color: typeof RED, brightness: number) => cue(id, t, { color, brightness })
  const effect = (id: string, t: number, end: number, type: EffectType = EffectType.Colorloop, p: SyncScoreCue['parameters'] = {}): SyncScoreCue => ({ lightId: id, startTime: t, endTime: end, type, parameters: p })

  // a new colour beats a simultaneous brightness drop (it was 'fall', which the score ignores)
  check('colour+drop: red to green with a brightness drop of 40 is a colour change, not a fall', kindsOfCues([solid('strip', 1, RED, 100), solid('strip', 2, GREEN, 60)]) === 'on,colour')
  check('colour+drop: the same drop in one colour is a fall', kindsOfCues([solid('strip', 1, GREEN, 100), solid('strip', 2, GREEN, 60)]) === 'on,fall')
  check('colour+drop: a small hue nudge with a drop stays a fall', kindsOfCues([solid('strip', 1, RED, 100), solid('strip', 2, { r: 255, g: 12, b: 0 }, 60)]) === 'on,fall')
  check('colour+rise: a new colour with a brightness rise is a rise', kindsOfCues([solid('strip', 1, RED, 40), solid('strip', 2, BLUE, 100)]) === 'on,rise')
  check('colour change at the same brightness is a colour change', kindsOfCues([solid('strip', 1, RED, 80), solid('strip', 2, BLUE, 80)]) === 'on,colour')
  check('colour+drop counts as onset-like and scores a hit against an onset', isOnsetLike('colour') && (() => {
    const r = score([solid('strip', onsets[0].time - 1, RED, 100), solid('strip', onsets[0].time, GREEN, 50)], { onsets: [onsets[0]] })
    return r.counts.onsetLikeChanges === 2 && r.hit.rate === 1
  })())
  check('fall: a drop below the step is no change at all', kindsOfCues([solid('strip', 1, RED, 100), solid('strip', 2, RED, 95)]) === 'on')

  // animated Effect cues
  check('effect: an animated effect is one effect change and an animated span', (() => {
    const r = extract([solid('strip', 1, RED, 100), effect('strip', 5, 9)])
    return r.changes.map(c => c.kind).join(',') === 'on,effect' && r.animatedSpans.length === 1 && r.animatedSpans[0].start === 5 && r.animatedSpans[0].end === 9
  })())
  check('effect: its span stops where the light\'s next cue starts', (() => {
    const r = extract([solid('strip', 1, RED, 100), effect('strip', 5, 9), solid('strip', 7, RED, 100)])
    return r.animatedSpans.length === 1 && r.animatedSpans[0].end === 7
  })())
  check('effect: a rainbow effect counts as an effect change', kindsOfCues([effect('strip', 3, 6, EffectType.Rainbow)]) === 'effect')
  check('effect: a scene or lifx effect on a Color cue is an effect change', kindsOfCues([cue('strip', 3, { nativeEffectName: 'Aurora' }), cue('lamp', 4, { lifxEffect: 'morph' })]).split(',').every(k => k === 'effect'))
  check('effect: switching an effect off is an off', kindsOfCues([effect('strip', 3, 6), solid('strip', 5, RED, 0)]) === 'effect,off')

  // an effect still running when a static cue arrives is interrupted: that cue is a change even if it repeats the state
  check('interrupted: a static cue repeating the state during a running effect is a colour change', kindsOfCues([solid('strip', 1, RED, 100), effect('strip', 5, 9), solid('strip', 7, RED, 100)]) === 'on,effect,colour')
  check('interrupted: not when the effect had already ended', kindsOfCues([solid('strip', 1, RED, 100), effect('strip', 5, 6), solid('strip', 7, RED, 100)]) === 'on,effect')
  check('interrupted: only the first static cue interrupts', kindsOfCues([solid('strip', 1, RED, 100), effect('strip', 5, 9), solid('strip', 6, RED, 100), solid('strip', 7, RED, 100)]) === 'on,effect,colour')
  check('interrupted: a following effect is an effect change again', kindsOfCues([solid('strip', 1, RED, 100), effect('strip', 5, 9), effect('strip', 7, 10)]) === 'on,effect,effect')

  // latency allowance follows the transport of the cue that makes each change
  const scenes = extract([cue('scenestrip', 2, { nativeEffectName: 'Aurora' }), cue('scenestrip', 4, { color: RED, brightness: 60 }), cue('scenestrip', 6, { color: BLUE, brightness: 60 })], { latencyAllowanceSec: { cloud_iot: 0.4 } })
  check('allowance by cue: a scene cue gets the cloud window (0.46 s), a solid colour on the same strip the LAN one (0.06 s)', scenes.changes.length === 3 && near(scenes.changes[0].halfWidth, 0.46, 1e-9) && scenes.changes.slice(1).every(c => near(c.halfWidth, 0.06, 1e-9)), JSON.stringify(scenes.changes))

  // full spectrum (header (f)): what the designer cannot show in one colour counts as all 8 hue buckets
  const full: Array<[string, SyncScoreCue]> = [
    ['a rainbow effect', cue('strip', 1, {}, EffectType.Rainbow)],
    ['a colorloop effect', cue('strip', 1, {}, EffectType.Colorloop)],
    ['a scene (nativeEffectName)', cue('strip', 1, { nativeEffectName: 'Aurora' })],
    ['a Govee music mode', cue('strip', 1, { goveeMusicMode: 'Rhythm' })],
    ['a LIFX morph', cue('lamp', 1, { lifxEffect: 'morph' })],
    ['a LIFX colorloop', cue('lamp', 1, { lifxEffect: 'colorloop' })],
  ]
  const sectionsOne = [{ startTime: 0, endTime: DURATION }]
  for (const [name, c] of full) {
    const r = score([c], { sections: sectionsOne })
    check(`full spectrum: ${name} counts as 8 hues`, isFullSpectrumCue(c) && r.hues.sections[0].hues === 8, JSON.stringify(r.hues.sections[0]))
  }
  check('full spectrum: a solid colour and a one-colour pulse are not', !isFullSpectrumCue(solid('strip', 1, RED, 100)) && !isFullSpectrumCue(cue('lamp', 1, { lifxEffect: 'pulse', color: RED })))
  check('full spectrum: a solid red is one hue', score([solid('strip', 1, RED, 100)], { sections: sectionsOne }).hues.sections[0].hues === 1)
}

// ---------- 15. the command-line tools: argument handling and a small end-to-end run (local files only, no network) ----------
{
  const toolDir = resolve(process.cwd(), '../tools/reference-analyzer')
  const scoreScript = join(toolDir, 'score-onsets.mjs')
  const analyzeScript = join(toolDir, 'analyze.mjs')
  const run = (script: string, args: string[]) => {
    const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 60000 })
    return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' }
  }
  const dir = mkdtempSync(join(tmpdir(), 'syncscore-cli-'))
  try {
    const analysis = join(dir, 'analysis.json')
    const changes = join(dir, 'changes.json')
    const tinyOnsets = Array.from({ length: 12 }, (_, i) => ({ time: 1 + i * 1.5, strength: 50 + i }))
    writeFileSync(analysis, JSON.stringify({ duration: 20, onsets: tinyOnsets, beats: [1, 2.5] }))
    writeFileSync(changes, JSON.stringify(tinyOnsets.map(o => o.time + 0.01)))

    const good = run(scoreScript, [analysis, '--changes', changes, '--shuffles', '20'])
    check('cli score: a normal run exits 0 and prints the report', good.code === 0 && /hit rate\s+100\.0%/.test(good.out) && /12 changes/.test(good.out) && /2 beats/.test(good.out), `${good.code} ${good.out} ${good.err}`)
    const flagFirst = run(scoreScript, ['--no-beats', analysis, '--changes', changes, '--shuffles', '20'])
    check('cli score: --no-beats before the file does not swallow it (the flag takes no value)', flagFirst.code === 0 && /0 beats/.test(flagFirst.out), `${flagFirst.code} ${flagFirst.err}`)
    const flagLast = run(scoreScript, [analysis, '--changes', changes, '--shuffles', '20', '--no-beats'])
    check('cli score: --no-beats after the options gives the same', flagLast.code === 0 && /0 beats/.test(flagLast.out))
    const lagged = run(scoreScript, [analysis, '--changes', changes, '--shuffles', '20', '--lag-ms', '-50'])
    check('cli score: a lag shifts the changes and they are compared with the audio at t - lag', lagged.code === 0 && /lag -50 ms/.test(lagged.out) && /12 changes/.test(lagged.out), lagged.out)
    writeFileSync(changes, JSON.stringify([0.02, 5.01, 19.99]))
    const clipped = run(scoreScript, [analysis, '--changes', changes, '--shuffles', '5', '--lag-ms', '50'])
    check('cli score: a change that falls before 0 after the lag shift is dropped (the duration filter)', clipped.code === 0 && /; 2 changes /.test(clipped.out), clipped.out)
    writeFileSync(changes, JSON.stringify(tinyOnsets.map(o => o.time + 0.01)))

    const badRuns: Array<[string, string[], RegExp]> = [
      ['a non-numeric tolerance', [analysis, '--tolerance-ms', 'abc'], /--tolerance-ms/],
      ['a zero tolerance', [analysis, '--tolerance-ms', '0'], /--tolerance-ms/],
      ['a negative latency', [analysis, '--latency-ms', '-5'], /--latency-ms/],
      ['an infinite lag', [analysis, '--lag-ms', 'Infinity'], /--lag-ms/],
      ['fractional shuffles', [analysis, '--shuffles', '2.5'], /--shuffles/],
      ['zero shuffles', [analysis, '--shuffles', '0'], /--shuffles/],
      ['a non-numeric seed', [analysis, '--seed', 'x'], /--seed/],
      ['an unknown option', [analysis, '--bogus'], /unknown option --bogus/],
      ['a missing value at the end', [analysis, '--changes'], /--changes needs a value/],
      ['a value that is the next option', [analysis, '--changes', '--no-beats'], /--changes needs a value/],
      ['no analysis file', [], /missing <analyzer-json>/],
      ['two analysis files', [analysis, analysis], /expected one/],
      ['a bad stream name', [analysis, '--stream', 'both'], /--stream/],
      ['a missing file', [join(dir, 'nope.json')], /cannot read/],
    ]
    for (const [name, args, re] of badRuns) {
      const r = run(scoreScript, args)
      check(`cli score: ${name} exits 2 with a clear message`, r.code === 2 && re.test(r.err), `${r.code} ${r.err.split('\n')[0]}`)
    }
    writeFileSync(join(dir, 'broken.json'), '{ not json')
    check('cli score: invalid JSON exits 2', run(scoreScript, [join(dir, 'broken.json')]).code === 2)
    const parsed = scoreArgs.parseScoreArgs(['--no-beats', 'a.json', '--lag-ms', '-50', '--seed', '3'])
    check('args: parseScoreArgs keeps the flag out of the values and reads negative numbers', parsed.file === 'a.json' && parsed.noBeats === true && parsed.lagMs === -50 && parsed.seed === 3 && parsed.shuffles === 100 && parsed.toleranceMs === 60, JSON.stringify(parsed))
    check('args: parseScoreArgs throws UsageError', (() => { try { scoreArgs.parseScoreArgs(['a.json', '--tolerance-ms', 'NaN']); return false } catch (e) { return e instanceof scoreArgs.UsageError } })())
    const header = readFileSync(scoreScript, 'utf8').split('\n').slice(0, 30)
    check('score-onsets.mjs: no literal backslash-n left in the header comments', !header.some(l => l.includes('\\n')))

    // analyze.mjs: only its argument handling runs (the checks fail before any media is read; no ffmpeg, no network)
    const noArgs = run(analyzeScript, [])
    check('cli analyze: no clip prints the usage, which lists --export-times, and exits 2', noArgs.code === 2 && /--export-times/.test(noArgs.err), `${noArgs.code} ${noArgs.err}`)
    const noPath = run(analyzeScript, [join(dir, 'clip.mp4'), '--export-times'])
    check('cli analyze: --export-times without a path exits 2', noPath.code === 2 && /--export-times needs a file path/.test(noPath.err), `${noPath.code} ${noPath.err}`)
    const nextOpt = run(analyzeScript, [join(dir, 'clip.mp4'), '--export-times', '--out', dir])
    check('cli analyze: --export-times followed by another option exits 2', nextOpt.code === 2 && /needs a file path/.test(nextOpt.err))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
console.log(`syncscore checks: ${passed} passed, ${failed} failed (${passed + failed} total)`)
if (failed > 0) process.exit(1)
