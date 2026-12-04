// Sync score of a change stream against audio onsets, in the same units as the designer's generated-show score
// (`frontend/src/services/showSyncScore.ts`; that file's header defines every metric). This is the plain-JS twin for a
// stream of change times, so a reference clip and a generated show can be compared number for number.
// `frontend/scripts/syncscore.checks.ts` checks that both give identical numbers on the same input. No dependencies.
import { mulberry32 } from './stats.mjs';

const EPS = 1e-9;
const MIN_SHIFT_S = 2;
const MIN_HEADROOM = 0.1; // chance must leave this much room (1 - baseline) for the lift to be normalised
const mean = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0);
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

function lowerBound(sorted, x) {
  let lo = 0, hi = sorted.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (sorted[mid] < x) lo = mid + 1; else hi = mid; }
  return lo;
}
function nearestDistance(sorted, x) {
  const i = lowerBound(sorted, x);
  return Math.min(i < sorted.length ? sorted[i] - x : Infinity, i > 0 ? x - sorted[i - 1] : Infinity);
}
const inSpans = (spans, t) => spans.some((s) => t >= s.start && t < s.end);

/** Onset-like = anything but a falling edge (fall, off). */
export const isOnsetLike = (kind) => kind !== 'fall' && kind !== 'off';

function sample({ changes, onsets, beats, duration, rests }, offset) {
  const times = Float64Array.from(changes, (c) => c.time);
  const maxHalf = changes.reduce((m, c) => Math.max(m, c.halfWidth), 0);
  const shift = (t) => (offset === 0 ? t : (((t + offset) % duration) + duration) % duration);
  let weightSum = 0, weightHit = 0, scored = 0, hits = 0;
  for (const o of onsets) {
    const t = shift(o.time);
    if (inSpans(rests, t)) continue;
    const w = Math.max(0, o.strength);
    weightSum += w; scored++;
    let hit = false;
    for (let i = lowerBound(times, t - maxHalf - EPS); i < times.length && times[i] <= t + maxHalf + EPS; i++) {
      if (Math.abs(times[i] - t) <= changes[i].halfWidth + EPS) { hit = true; break; }
    }
    if (hit) { weightHit += w; hits++; }
  }
  const hit = scored === 0 ? 0 : weightSum > 0 ? weightHit / weightSum : hits / scored;
  const refs = Float64Array.from([...onsets.map((o) => shift(o.time)), ...beats.map(shift)]).sort();
  let near = 0;
  for (const c of changes) if (nearestDistance(refs, c.time) <= c.halfWidth + EPS) near++;
  return { hit, unweightedHit: scored === 0 ? 0 : hits / scored, precision: changes.length === 0 ? 0 : near / changes.length, scored };
}

function metric(rate, baseline) {
  const lift = rate - baseline, headroom = 1 - baseline;
  return { rate, baseline, lift, liftNorm: headroom >= MIN_HEADROOM ? clamp01(lift / headroom) : 0 };
}

/** Moments: changes merged when within `merge` seconds of the moment's first change. */
export function showMoments(times, merge) {
  const out = [];
  for (const t of [...times].sort((a, b) => a - b)) if (out.length === 0 || t - out[out.length - 1] > merge) out.push(t);
  return out;
}

export function burstiness(moments, duration, windowSec) {
  const windows = Math.max(1, Math.ceil(duration / windowSec - EPS)), counts = new Array(windows).fill(0);
  for (const t of moments) if (t >= 0 && t < duration) counts[Math.min(windows - 1, Math.floor(t / windowSec))]++;
  const m = mean(counts);
  if (m <= 0) return { cv: 0, windows, meanMomentsPerWindow: 0 };
  return { cv: Math.sqrt(mean(counts.map((c) => (c - m) ** 2))) / m, windows, meanMomentsPerWindow: m };
}

/** Share of [0, duration] inside change-free stretches of at least `minGap` seconds. */
export function changeFreeGaps(moments, duration, minGap) {
  let cursor = 0, total = 0, longest = 0, count = 0;
  const take = (gap) => { if (gap >= minGap - EPS) { total += gap; count++; longest = Math.max(longest, gap); } };
  for (const t of [...moments].sort((a, b) => a - b)) {
    if (t >= duration) break;
    take(t - cursor);
    cursor = Math.max(cursor, t);
  }
  take(duration - cursor);
  return { share: duration > 0 ? total / duration : 0, longest, count };
}

/**
 * changes: [{time, kind?, halfWidth?}] (no kind = a rise); onsets: [{time, strength}]; beats: [seconds];
 * restBlocks: [{start, end}] to ignore onsets in. Latency allowance (seconds) widens every change's window.
 * Changes outside [0, duration) are dropped; a negative or non-finite duration counts as 0.
 */
export function scoreChangeStream({
  changes, onsets, beats = [], duration: rawDuration, restBlocks = [], toleranceSec = 0.06, latencyAllowanceSec = 0,
  baselineShuffles = 100, seed = 1, minGapSec = 0.4, momentMergeSec = 0.05, burstWindowSec = 0.5,
}) {
  const duration = Math.max(0, Number.isFinite(rawDuration) ? rawDuration : 0);
  const half = toleranceSec + Math.max(0, latencyAllowanceSec);
  // changes inside the song only (as the TypeScript module filters its cues), applied after any lag shift the caller made
  const all = changes
    .filter((c) => c.time >= 0 && c.time < duration)
    .map((c) => ({ time: c.time, kind: c.kind ?? 'rise', halfWidth: c.halfWidth ?? half }))
    .sort((a, b) => a.time - b.time);
  const onsetLike = all.filter((c) => isOnsetLike(c.kind));
  const ons = onsets.filter((o) => o.time >= 0 && o.time < duration), bts = beats.filter((b) => b >= 0 && b < duration);
  const input = { changes: onsetLike, onsets: ons, beats: bts, duration, rests: restBlocks };
  const actual = sample(input, 0), rnd = mulberry32(seed), minShift = Math.min(MIN_SHIFT_S, duration * 0.1);
  const hitBase = [], precBase = [];
  for (let i = 0; i < baselineShuffles; i++) {
    const s = sample(input, minShift + rnd() * Math.max(0, duration - 2 * minShift));
    if (s.scored > 0) hitBase.push(s.hit);
    precBase.push(s.precision);
  }
  const moments = showMoments(all.map((c) => c.time), momentMergeSec);
  const gaps = changeFreeGaps(moments, duration, minGapSec);
  return {
    toleranceSec, halfWidthSec: half,
    counts: { changes: all.length, onsetLikeChanges: onsetLike.length, onsets: ons.length, onsetsScored: actual.scored, onsetsIgnoredInRest: ons.length - actual.scored, restBlocks: restBlocks.length },
    hit: { ...metric(actual.hit, mean(hitBase)), unweightedRate: actual.unweightedHit },
    precision: metric(actual.precision, mean(precBase)),
    burstiness: { ...burstiness(moments, duration, burstWindowSec), moments: moments.length },
    gaps: { darkGapShare: gaps.share, darkGapPct: gaps.share * 100, longestGapSec: gaps.longest, gapCount: gaps.count },
  };
}
