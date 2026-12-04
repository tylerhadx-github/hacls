/**
 * Headless checks for the Pulse Lock extractor (`src/services/pulseExtractor.ts`, Slice 1 of docs/delivery/pulse-lock.md).
 * Run with `yarn check:pulselock`. Synthetic, deterministic fixtures only: no audio, no network, no Home Assistant, no
 * hardware. `Math.random` is replaced by a function that throws, so any use of it fails the run.
 *
 * Fixtures: a Carol-like 3/4 four-note ostinato at 152 BPM (jitter, 10% missing, 10% stray onsets), a 4/4 drum groove at
 * 128 BPM, a noisy aperiodic section, a tempo change between two sections, a >4 Hz input, slow tempo drift, band fields.
 */
import { beatGrid } from '../src/services/songStructure'
import {
  extractPulse, PULSE_DEFAULTS, satisfiesPulseRate,
  type PulseOnset, type PulseOptions, type PulseResult, type PulseSection,
} from '../src/services/pulseExtractor'
import type { TimingMark } from '../src/services/timingImport'

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) passed++
  else {
    failed++
    console.error(`FAIL ${name}${detail ? `: ${detail}` : ''}`)
  }
}

// Any use of Math.random fails the run (determinism is part of the contract).
const realRandom = Math.random
Math.random = () => { throw new Error('Math.random must not be used') }

// ---------- deterministic generator ----------
const mulberry32 = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const round3 = (v: number) => Math.round(v * 1000) / 1000

interface NoteSpec { beat: number, level: number }
interface Fixture { onsets: PulseOnset[], truth: number[], section: PulseSection }

interface FixtureSpec {
  seed: number
  start: number
  end: number
  /** Time of beat 0 of bar 0. */
  origin: number
  bpm: number
  /** BPM at the end of the section when the tempo drifts linearly (default: constant). */
  bpmEnd?: number
  beatsPerBar: number
  notes: NoteSpec[]
  /** Strength of a note with level 1. */
  loudness: number
  jitter: number
  missing: number
  stray: number
  /** Notes that count as the truth (default: all). */
  truthLevelMin?: number
}

const barNotes = (spec: FixtureSpec): Fixture => {
  const rand = mulberry32(spec.seed)
  const p0 = 60 / spec.bpm
  const p1 = 60 / (spec.bpmEnd ?? spec.bpm)
  const totalBeats = ((spec.end - spec.origin) / ((p0 + p1) / 2)) + 8
  const timeOf = (beat: number) => spec.origin + p0 * beat + ((p1 - p0) * beat * beat) / (2 * totalBeats)
  const truth: number[] = []
  const onsets: PulseOnset[] = []
  for (let bar = 0; ; bar++) {
    if (timeOf(bar * spec.beatsPerBar) >= spec.end) break
    for (const note of spec.notes) {
      const t = timeOf(bar * spec.beatsPerBar + note.beat)
      if (t < spec.start || t >= spec.end) continue
      if (note.level >= (spec.truthLevelMin ?? 0)) truth.push(t)
      if (rand() < spec.missing) continue
      const strength = Math.round(spec.loudness * note.level * (0.9 + 0.2 * rand()))
      onsets.push({ time: round3(t + (rand() * 2 - 1) * spec.jitter), strength, pitchHz: 0 })
    }
  }
  const strays = Math.round(spec.stray * onsets.length)
  const near = (t: number) => truth.some(x => Math.abs(x - t) < 0.04) || onsets.some(o => Math.abs(o.time - t) < 0.06)
  for (let added = 0, guard = 0; added < strays && guard < strays * 50; guard++) {
    const t = round3(spec.start + rand() * (spec.end - spec.start))
    if (near(t)) continue
    onsets.push({ time: t, strength: Math.round(spec.loudness * (0.3 + 0.7 * rand())), pitchHz: 0 })
    added++
  }
  onsets.sort((a, b) => a.time - b.time)
  truth.sort((a, b) => a - b)
  return { onsets, truth, section: { startTime: spec.start, endTime: spec.end } }
}

const carolNotes = (beats: number): NoteSpec[] => [0, 1, 1.5, 2].map(beat => ({ beat: Math.min(beat, beats), level: 1 }))
const drumNotes: NoteSpec[] = [
  { beat: 0, level: 1 }, { beat: 1, level: 0.9 }, { beat: 2, level: 1 }, { beat: 3, level: 0.9 },
  { beat: 0.5, level: 0.32 }, { beat: 1.5, level: 0.32 }, { beat: 2.5, level: 0.32 }, { beat: 3.5, level: 0.32 },
]

// ---------- metrics ----------
interface Score { errors: number[], precision: number, recall: number, f1: number, median: number, p95: number }
const percentile = (sorted: number[], q: number) => (sorted.length === 0 ? Infinity : sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)])

/** Match output times to the true note times (one to one, nearest within `tol`) and score them. */
const score = (times: number[], truth: number[], tol = 0.05): Score => {
  const used = new Set<number>()
  const errors: number[] = []
  for (const t of times) {
    let best = -1
    let bestDist = Infinity
    for (let i = 0; i < truth.length; i++) {
      if (used.has(i)) continue
      const d = Math.abs(truth[i] - t)
      if (d < bestDist) { bestDist = d; best = i }
    }
    if (best >= 0 && bestDist <= tol) { used.add(best); errors.push(bestDist) }
  }
  const precision = times.length === 0 ? 0 : errors.length / times.length
  const recall = truth.length === 0 ? 0 : errors.length / truth.length
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall)
  const sorted = [...errors].sort((a, b) => a - b)
  return { errors, precision, recall, f1, median: percentile(sorted, 0.5), p95: percentile(sorted, 0.95) }
}
/** The plan's targets: median <= 15 ms, p95 <= 35 ms, F1 >= 0.90. */
const meetsTargets = (s: Score) => s.median <= 0.015 && s.p95 <= 0.035 && s.f1 >= 0.9
const fmt = (s: Score) => `median ${(s.median * 1000).toFixed(1)} ms, p95 ${(s.p95 * 1000).toFixed(1)} ms, precision ${s.precision.toFixed(3)}, recall ${s.recall.toFixed(3)}, F1 ${s.f1.toFixed(3)}`

const run = (fixture: Fixture, grid: number[], options: PulseOptions = {}): PulseResult =>
  extractPulse(fixture.onsets, fixture.section, grid, options)

const gridOf = (bpm: number, duration: number) => beatGrid([], bpm, duration)

// ---------- Fixture A: Carol-like 3/4 ostinato, 152 BPM, three sections ----------
const CAROL_BPM = 152
const carolSection = (seed: number, start: number, end: number, loudness: number, extra: Partial<FixtureSpec> = {}): Fixture =>
  barNotes({
    seed, start, end, origin: 0.37, bpm: CAROL_BPM, beatsPerBar: 3, notes: carolNotes(3), loudness,
    jitter: 0.01, missing: 0.1, stray: 0.1, ...extra,
  })
const carolParts = [carolSection(11, 0, 30, 45), carolSection(12, 30, 90, 95), carolSection(13, 90, 120, 40)]
const carolGrid = gridOf(CAROL_BPM, 120)

const t0 = Date.now()
const carolResults = carolParts.map(f => run(f, carolGrid, { bpm: CAROL_BPM }))
const elapsed = Date.now() - t0

carolParts.forEach((fixture, i) => {
  const result = carolResults[i]
  const s = score(result.times, fixture.truth)
  check(`A${i + 1} Carol section is an ostinato lock`, result.source === 'ostinato', `${result.source}: ${result.reason}`)
  check(`A${i + 1} confidence is high`, result.confidence >= 0.8, `confidence ${result.confidence}`)
  check(`A${i + 1} bar period is 3 beats (1.184 s)`, Math.abs(result.period - 180 / CAROL_BPM) < 0.005, `period ${result.period}`)
  check(`A${i + 1} four notes per bar`, result.pattern.length === 4 && result.grid?.slotsPerBar === 6, `pattern ${result.pattern} grid ${JSON.stringify(result.grid)}`)
  check(`A${i + 1} meets the alignment targets`, meetsTargets(s), fmt(s))
  check(`A${i + 1} obeys the rate limits`, satisfiesPulseRate(result.times), 'rate')
  check(`A${i + 1} was not clamped (4 notes per 1.184 s are within 4 per second)`, !result.clamped, 'clamped')
  check(`A${i + 1} pulses stay inside the section`, result.times.every(t => t >= fixture.section.startTime && t < fixture.section.endTime), 'range')
  console.log(`  A${i + 1} [${fixture.section.startTime}-${fixture.section.endTime} s] ${result.source}, period ${result.period}, pattern [${result.pattern}], confidence ${result.confidence}: ${fmt(s)}`)
})
const carolTruth = carolParts.flatMap(f => f.truth)
const carolTimes = carolResults.flatMap(r => r.times)
const carolScore = score(carolTimes, carolTruth)
check('A overall median <= 15 ms', carolScore.median <= 0.015, fmt(carolScore))
check('A overall p95 <= 35 ms', carolScore.p95 <= 0.035, fmt(carolScore))
check('A overall F1 >= 0.90', carolScore.f1 >= 0.9, fmt(carolScore))
console.log(`  A overall (${carolTruth.length} true notes, ${carolTimes.length} pulses): ${fmt(carolScore)}; 3 sections in ${elapsed} ms`)

// A with a wrong bpm hint, no hint, and no beat grid: the onsets decide.
for (const [label, grid, options] of [
  ['wrong bpm hint (128)', gridOf(128, 120), { bpm: 128 }],
  ['no hint and no grid', [], {}],
] as Array<[string, number[], PulseOptions]>) {
  const r = run(carolParts[1], grid, options)
  const s = score(r.times, carolParts[1].truth)
  check(`A ${label}: still locks`, r.source === 'ostinato' && meetsTargets(s), `${r.source} ${fmt(s)}`)
}

// A with imported timing (TimingMark, no strength, no jitter) goes through the same extractor.
{
  const marks: TimingMark[] = carolParts[1].truth.map(time => ({ time }))
  const r = extractPulse(marks, carolParts[1].section, [], {})
  const s = score(r.times, carolParts[1].truth)
  check('A imported timing marks lock', r.source === 'ostinato' && s.f1 >= 0.99 && s.median <= 0.003, `${r.source} ${fmt(s)}`)
}

// ---------- Fixture B: 4/4 drum groove, 128 BPM ----------
const drums = barNotes({
  seed: 21, start: 0, end: 60, origin: 0.12, bpm: 128, beatsPerBar: 4, notes: drumNotes, loudness: 95,
  jitter: 0.008, missing: 0.1, stray: 0.1, truthLevelMin: 0.5,
})
const drumResult = run(drums, gridOf(128, 60), { bpm: 128 })
const drumScore = score(drumResult.times, drums.truth)
check('B drum groove locks to the onsets', drumResult.source === 'ostinato', `${drumResult.source}: ${drumResult.reason}`)
check('B drum pulses meet the alignment targets (kick and snare = quarter notes)', meetsTargets(drumScore), fmt(drumScore))
check('B hi-hat eighths (4.27 Hz) are clamped away', drumResult.clamped && satisfiesPulseRate(drumResult.times), `clamped ${drumResult.clamped}`)
check('B pulse rate is the quarter-note rate (2.13 Hz)', Math.abs(drumResult.times.length / 60 - 128 / 60) < 0.1, `${(drumResult.times.length / 60).toFixed(2)} pulses/s`)
console.log(`  B ${drumResult.source}, period ${drumResult.period}, pattern [${drumResult.pattern}], confidence ${drumResult.confidence}, clamped ${drumResult.clamped}: ${fmt(drumScore)}`)

// ---------- Fixture C: noisy section without a pattern ----------
const noiseRand = mulberry32(31)
const noiseOnsets = (meanGap: number, seconds: number): PulseOnset[] => {
  const list: PulseOnset[] = []
  for (let t = 0.5; t < seconds;) {
    t += 0.06 + -Math.log(1 - noiseRand()) * (meanGap - 0.06)
    if (t < seconds) list.push({ time: round3(t), strength: Math.round(20 + 80 * noiseRand()), pitchHz: 0 })
  }
  return list
}
const noiseSection = { startTime: 0, endTime: 90 }
for (const [label, meanGap] of [['sparse noise (3.5 onsets/s)', 0.28], ['dense noise (10 onsets/s)', 0.1]] as Array<[string, number]>) {
  const noise = noiseOnsets(meanGap, 90)
  const grid = gridOf(120, 90)
  const withGrid = extractPulse(noise, noiseSection, grid, { bpm: 120 })
  check(`C ${label}: never an ostinato lock`, withGrid.source !== 'ostinato', `${withGrid.source} confidence ${withGrid.confidence}`)
  check(`C ${label}: falls back to the beat grid`, withGrid.source === 'beatgrid' && withGrid.times.length > 0, withGrid.source)
  check(`C ${label}: fallback pulses are beat-grid times only`, withGrid.times.every(t => grid.some(g => Math.abs(g - t) < 0.0006)), 'not on grid')
  check(`C ${label}: fallback obeys the rate limits`, satisfiesPulseRate(withGrid.times), 'rate')
  const withoutGrid = extractPulse(noise, noiseSection, [], {})
  check(`C ${label}: no beat grid -> none, no pulses`, withoutGrid.source === 'none' && withoutGrid.times.length === 0 && withoutGrid.pattern.length === 0, withoutGrid.source)
  console.log(`  C ${label}: with grid -> ${withGrid.source} (best rejected lock ${withGrid.confidence}, ${withGrid.times.length} pulses), without -> ${withoutGrid.source}`)
}
{
  const few = extractPulse([{ time: 1, strength: 80 }, { time: 2, strength: 80 }, { time: 3, strength: 80 }], { startTime: 0, endTime: 10 }, [], {})
  check('C three onsets and no grid -> none', few.source === 'none' && few.times.length === 0, few.source)
  const empty = extractPulse([], { startTime: 0, endTime: 10 }, gridOf(120, 10), {})
  check('C no onsets, a beat grid -> beat grid only', empty.source === 'beatgrid' && empty.times.every(t => t >= 0 && t < 10), empty.source)
  check('C no onsets, no grid -> none', extractPulse([], { startTime: 0, endTime: 10 }, [], {}).source === 'none', 'none')
  check('C invalid section -> none', extractPulse([{ time: 1 }], { startTime: 5, endTime: 5 }, [], {}).source === 'none', 'none')
  const weak = extractPulse(carolParts[1].onsets.map(o => ({ ...o, strength: 3 })), carolParts[1].section, [], {})
  check('C onsets below the strength floor give no pulses', weak.source === 'none' && weak.times.length === 0, weak.source)
}

// ---------- Fixture E: tempo change between two sections ----------
{
  const first = barNotes({
    seed: 41, start: 0, end: 40, origin: 0.2, bpm: 128, beatsPerBar: 4, notes: drumNotes, loudness: 95,
    jitter: 0.008, missing: 0.1, stray: 0.1, truthLevelMin: 0.5,
  })
  const second = barNotes({
    seed: 42, start: 40, end: 90, origin: 40.3, bpm: 152, beatsPerBar: 3, notes: carolNotes(3), loudness: 90,
    jitter: 0.01, missing: 0.1, stray: 0.1,
  })
  const all = [...first.onsets, ...second.onsets]
  const stale = gridOf(128, 90) // the song-level tempo (128) is wrong for the second section
  const r1 = extractPulse(all, first.section, stale, { bpm: 128 })
  const r2 = extractPulse(all, second.section, stale, { bpm: 128 })
  const s1 = score(r1.times, first.truth)
  const s2 = score(r2.times, second.truth)
  check('E section 1 (128 BPM) locks and aligns', r1.source === 'ostinato' && meetsTargets(s1), `${r1.source} ${fmt(s1)}`)
  check('E section 2 (152 BPM, song tempo says 128) locks and aligns', r2.source === 'ostinato' && meetsTargets(s2), `${r2.source} ${fmt(s2)}`)
  check('E section 2 found the new bar period (1.184 s)', Math.abs(r2.period - 180 / 152) < 0.005, `period ${r2.period}`)
  const gap1 = (r1.times[r1.times.length - 1] - r1.times[0]) / (r1.times.length - 1)
  check('E section 1 pulses are quarter notes of 128 BPM', Math.abs(gap1 - 60 / 128) < 0.004, `mean gap ${gap1.toFixed(4)}`)
  console.log(`  E section 1: period ${r1.period} ${fmt(s1)}; section 2: period ${r2.period} ${fmt(s2)}`)
}

// ---------- Fixture D: input faster than 4 Hz ----------
{
  const fast = barNotes({
    seed: 51, start: 0, end: 40, origin: 0.1, bpm: 175, beatsPerBar: 1, notes: [{ beat: 0, level: 1 }, { beat: 0.5, level: 1 }], loudness: 90,
    jitter: 0.008, missing: 0.05, stray: 0.05,
  })
  const r = run(fast, gridOf(175, 40), { bpm: 175 })
  const maxInWindow = r.times.reduce((best, t, i) => Math.max(best, r.times.filter(u => u >= t && u < t + 1 - 1e-9).length + 0 * i), 0)
  const minGap = r.times.reduce((best, t, i) => (i === 0 ? best : Math.min(best, t - r.times[i - 1])), Infinity)
  const s = score(r.times, fast.truth)
  check('D 5.83 Hz input is clamped', r.clamped && r.source === 'ostinato', `${r.source} clamped ${r.clamped}`)
  check('D at most 4 pulses in any 1 s window', maxInWindow <= 4, `max ${maxInWindow}`)
  check('D no gap under the minimum gap', minGap >= PULSE_DEFAULTS.minGap - 1e-9, `min gap ${minGap.toFixed(3)}`)
  check('D the kept pulses are real note times', s.errors.length === r.times.length && s.median <= 0.015, fmt(s))
  check('D validator agrees', satisfiesPulseRate(r.times), 'rate')
  console.log(`  D ${r.times.length} pulses in 40 s (${(r.times.length / 40).toFixed(2)}/s) from ${fast.truth.length} notes (${(fast.truth.length / 40).toFixed(2)}/s), max ${maxInWindow} per second, min gap ${(minGap * 1000).toFixed(0)} ms: ${fmt(s)}`)

  const fastGrid = Array.from({ length: 300 }, (_, i) => round3(i * 0.1)) // 10 Hz beat grid, no onsets
  const g = extractPulse([], { startTime: 0, endTime: 30 }, fastGrid, {})
  check('D 10 Hz beat-grid fallback is clamped to the limits', g.source === 'beatgrid' && g.clamped && satisfiesPulseRate(g.times) && g.times.length > 0, `${g.source} ${g.times.length}`)

  const slow = run(carolParts[1], carolGrid, { bpm: CAROL_BPM, maxRate: 2.5 })
  check('D maxRate 2.5 on the Carol ostinato thins it to <= 2 per second', slow.source === 'ostinato' && slow.clamped && satisfiesPulseRate(slow.times, 2.5), `${slow.source} clamped ${slow.clamped}`)
  console.log(`  D maxRate 2.5 on A2: ${slow.times.length} pulses (full ${carolResults[1].times.length}), pattern [${slow.pattern}] over ${slow.grid?.barsPerPattern} bar(s)`)
}

// ---------- Fixture F: tempo drift inside one section ----------
{
  const drift = (bpmEnd: number) => barNotes({
    seed: 61, start: 0, end: 60, origin: 0.37, bpm: 152, bpmEnd, beatsPerBar: 3, notes: carolNotes(3), loudness: 90,
    jitter: 0.01, missing: 0.1, stray: 0.1,
  })
  const slight = drift(153)
  const r = run(slight, gridOf(152.5, 60), { bpm: 152.5 })
  const s = score(r.times, slight.truth)
  check('F 0.7% tempo drift over 60 s: locks and aligns', r.source === 'ostinato' && meetsTargets(s), `${r.source} ${fmt(s)} ${r.reason}`)
  console.log(`  F drift 152->153 BPM: ${r.source}, ${fmt(s)}`)
  // A large drift (2.6%) breaks the constant-period model. It must fall back, never emit misaligned pulses.
  const large = drift(156)
  const rl = run(large, gridOf(154, 60), { bpm: 154 })
  const sl = score(rl.times, large.truth)
  check('F 2.6% drift: falls back or stays aligned (never misaligned ostinato pulses)', rl.source !== 'ostinato' || meetsTargets(sl), `${rl.source} ${fmt(sl)}`)
  console.log(`  F drift 152->156 BPM (known limit): ${rl.source}, ${fmt(sl)}`)
}

// ---------- Band fields: used when present, ignored when absent ----------
{
  const bells = carolParts[1]
  const kickRand = mulberry32(71)
  const withBands: PulseOnset[] = bells.onsets.map(o => ({ ...o, bassStrength: 4, midStrength: 92, highStrength: 4 }))
  for (let t = 30.3; t < 90; t += 0.12 + kickRand() * 0.5) {
    withBands.push({ time: round3(t), strength: 100, pitchHz: 80, bassStrength: 92, midStrength: 5, highStrength: 3 })
  }
  withBands.sort((a, b) => a.time - b.time)
  const mid = extractPulse(withBands, bells.section, carolGrid, { bpm: CAROL_BPM, band: 'mid' })
  const sMid = score(mid.times, bells.truth)
  check('Band mid ignores loud bass-band hits and locks the bells', mid.source === 'ostinato' && meetsTargets(sMid), `${mid.source} ${fmt(sMid)}`)
  const plainAll = run(bells, carolGrid, { bpm: CAROL_BPM })
  const plainMid = run(bells, carolGrid, { bpm: CAROL_BPM, band: 'mid' })
  check('Band mid without band fields falls back to broadband strength (same output)', JSON.stringify(plainAll) === JSON.stringify(plainMid), 'differs')
  console.log(`  band 'mid' with kick contamination: ${mid.source}, ${fmt(sMid)}`)
}

// ---------- Seed sweep: the fixtures above are not a lucky draw ----------
{
  const SEEDS = 16
  let carolOk = 0
  let drumOk = 0
  let noiseOk = 0
  const worst = { median: 0, p95: 0, f1: 1 }
  for (let i = 0; i < SEEDS; i++) {
    const carol = carolSection(100 + i, 0, 40, 70, { origin: 0.05 + i * 0.07, jitter: 0.01 })
    const rc = run(carol, gridOf(CAROL_BPM, 40), { bpm: CAROL_BPM })
    const sc = score(rc.times, carol.truth)
    if (rc.source === 'ostinato' && meetsTargets(sc)) carolOk++
    worst.median = Math.max(worst.median, sc.median)
    worst.p95 = Math.max(worst.p95, sc.p95)
    worst.f1 = Math.min(worst.f1, sc.f1)

    const drum = barNotes({
      seed: 300 + i, start: 0, end: 40, origin: 0.03 * i, bpm: 128, beatsPerBar: 4, notes: drumNotes, loudness: 95,
      jitter: 0.008, missing: 0.1, stray: 0.1, truthLevelMin: 0.5,
    })
    const rd = run(drum, gridOf(128, 40), { bpm: 128 })
    if (rd.source === 'ostinato' && meetsTargets(score(rd.times, drum.truth))) drumOk++

    const rn = extractPulse(noiseOnsets(i % 2 === 0 ? 0.28 : 0.1, 60), { startTime: 0, endTime: 60 }, gridOf(120, 60), { bpm: 120 })
    if (rn.source === 'beatgrid') noiseOk++
  }
  check(`Seed sweep: Carol-like section meets the targets on ${SEEDS}/${SEEDS} seeds`, carolOk === SEEDS, `${carolOk}/${SEEDS}`)
  check(`Seed sweep: drum groove meets the targets on ${SEEDS}/${SEEDS} seeds`, drumOk === SEEDS, `${drumOk}/${SEEDS}`)
  check(`Seed sweep: random noise never locks (beat-grid fallback on ${SEEDS}/${SEEDS} seeds)`, noiseOk === SEEDS, `${noiseOk}/${SEEDS}`)
  console.log(`  sweep (${SEEDS} seeds): Carol ${carolOk}, drums ${drumOk}, noise fallback ${noiseOk}; worst Carol median ${(worst.median * 1000).toFixed(1)} ms, p95 ${(worst.p95 * 1000).toFixed(1)} ms, F1 ${worst.f1.toFixed(3)}`)
}

// ---------- Determinism, immutability ----------
{
  const frozen = carolParts[1].onsets.map(o => Object.freeze({ ...o }))
  Object.freeze(frozen)
  const grid = Object.freeze([...carolGrid])
  const a = extractPulse(frozen, carolParts[1].section, grid, { bpm: CAROL_BPM })
  const b = extractPulse(frozen, carolParts[1].section, grid, { bpm: CAROL_BPM })
  check('Determinism: same input, same output (frozen inputs, Math.random throws)', JSON.stringify(a) === JSON.stringify(b) && a.times.length > 0, 'differs')
  check('Output equals the unfrozen run', JSON.stringify(a) === JSON.stringify(carolResults[1]), 'differs from the first run')
  check('Output shape', a.pattern.every(k => Number.isInteger(k) && k >= 0 && k < (a.grid?.slotsPerBar ?? 0) * (a.grid?.barsPerPattern ?? 1)) && a.times.every((t, i) => i === 0 || t > a.times[i - 1]), 'shape')
}

// ---------- Mutation sanity: the targets must catch a wrong output ----------
{
  const real = carolResults[1]
  const truth = carolParts[1].truth
  check('Mutation baseline passes', meetsTargets(score(real.times, truth)), fmt(score(real.times, truth)))
  const shifted = score(real.times.map(t => t + 0.05), truth)
  check('Mutation: shifting the output by 50 ms fails the check', !meetsTargets(shifted), fmt(shifted))
  console.log(`  mutation +50 ms: ${fmt(shifted)} -> ${meetsTargets(shifted) ? 'NOT caught' : 'caught'}`)
  const early = score(real.times.map(t => t - 0.03), truth)
  check('Mutation: shifting the output by -30 ms fails the check', !meetsTargets(early), fmt(early))
  const thinned = score(real.times.filter((_, i) => i % 2 === 0), truth)
  check('Mutation: dropping every other pulse fails the check', !meetsTargets(thinned), fmt(thinned))
  const invented = score([...real.times, ...real.times.map(t => t + 0.1)].sort((a, b) => a - b), truth)
  check('Mutation: adding invented pulses fails the check', !meetsTargets(invented), fmt(invented))
}

// ---------- I1, I2, I3: short-section long-period, non-integer boundaries, full-band downbeats ----------
{
  // I1: short section (~9 s) with long bar period (~1.5 s, 80 BPM 2/4 or 160 BPM 4/4) — refinePeriod fine pass must stay valid
  const shortSec = { startTime: 0, endTime: 9.2 }
  const longPeriod = 1.5
  const shortOnsets: PulseOnset[] = []
  for (let b = 0; b < 6; b++) {
    shortOnsets.push({ time: b * longPeriod + 0.1, strength: 85 })
    shortOnsets.push({ time: b * longPeriod + 0.6, strength: 75 })
  }
  const shortRes = extractPulse(shortOnsets, shortSec, gridOf(80, 10), { bpm: 80 })
  check('I1: short-section long-period fixture locks accurately',
    shortRes.source === 'ostinato' && shortRes.times.length >= 10 && Math.abs(shortRes.period - longPeriod) < 0.05,
    `source=${shortRes.source} period=${shortRes.period} times=${shortRes.times.length}`)

  // I2: non-integer section boundaries — rounded output times must stay strictly inside [startTime, endTime) and satisfy rate limits
  const fracSec = { startTime: 10.0004, endTime: 22.0004 }
  const fracOnsets: PulseOnset[] = []
  for (let t = 10.0005; t < 22.0; t += 0.35) fracOnsets.push({ time: t, strength: 80 })
  const fracGrid: number[] = []
  for (let t = 10.0004; t < 22.0004; t += 0.4) fracGrid.push(t)
  const fracRes = extractPulse(fracOnsets, fracSec, fracGrid, { bpm: 150 })
  const fracBeat = extractPulse([], fracSec, fracGrid, { bpm: 150 })
  check('I2: ostinato times after round3 stay strictly inside non-integer [start, end) and satisfy rate limit',
    fracRes.times.length > 0
    && fracRes.times.every(t => t >= fracSec.startTime && t < fracSec.endTime)
    && satisfiesPulseRate(fracRes.times),
    JSON.stringify([fracRes.times[0], fracRes.times[fracRes.times.length - 1]]))
  check('I2: beatgrid times after round3 stay strictly inside non-integer [start, end) and satisfy rate limit',
    fracBeat.times.length > 0
    && fracBeat.times.every(t => t >= fracSec.startTime && t < fracSec.endTime)
    && satisfiesPulseRate(fracBeat.times),
    JSON.stringify([fracBeat.times[0], fracBeat.times[fracBeat.times.length - 1]]))

  // I3: full-band downbeats (equal bass/mid/high = 90 -> share 0.333) must survive when band='mid', while weak bass (25/85/25) is still dropped for band='bass', and negatives are clamped
  const bandSec = { startTime: 0, endTime: 20 }
  const bandOnsets: PulseOnset[] = []
  for (let i = 0; i < 40; i++) {
    const t = i * 0.5 + 0.1
    if (i % 4 === 0) {
      // Full-band downbeat: all three bands strong (share = 0.333)
      bandOnsets.push({ time: t, strength: 95, bassStrength: 90, midStrength: 90, highStrength: 90 })
    } else {
      // Mid bell hit with weak bass/high (and negative stray test)
      bandOnsets.push({ time: t, strength: 80, bassStrength: i === 1 ? -10 : 25, midStrength: 85, highStrength: 25 })
    }
  }
  const midRes = extractPulse(bandOnsets, bandSec, gridOf(120, 20), { bpm: 120, band: 'mid' })
  const bassRes = extractPulse(bandOnsets, bandSec, gridOf(120, 20), { bpm: 120, band: 'bass' })
  const downbeatsHitInMid = [0.1, 2.1, 4.1, 6.1, 8.1].filter(db => midRes.times.some(t => Math.abs(t - db) <= 0.035)).length
  check('I3: full-band downbeats (share 0.333, wanted 90) are kept for band="mid"',
    midRes.source === 'ostinato' && downbeatsHitInMid === 5,
    `source=${midRes.source} downbeats=${downbeatsHitInMid}/5`)
  check('I3: band="bass" still separates bass downbeats from mid-only bell hits',
    bassRes.times.length < midRes.times.length,
    `bass=${bassRes.times.length} mid=${midRes.times.length}`)
}

Math.random = realRandom
console.log(`pulselock checks: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
