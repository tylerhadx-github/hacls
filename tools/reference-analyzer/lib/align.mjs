// Pulse alignment of event times against a reference (audio onsets or a beat grid), with a shuffled baseline.
//
// Convention: lag L (seconds) is how late the video is relative to the audio. An event at video time t is
// compared with the reference at t - L. So a positive best lag means the lights follow the sound.
import { mean, mulberry32, percentile, sd } from './stats.mjs';

const EPS = 1e-9;

/** Distance from x to the nearest value of the sorted array ref (Infinity if empty). */
export function nearestDist(ref, x) {
  let lo = 0, hi = ref.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (ref[mid] < x) lo = mid + 1; else hi = mid; }
  return Math.min(lo < ref.length ? ref[lo] - x : Infinity, lo > 0 ? x - ref[lo - 1] : Infinity);
}

/** Share of event times (array of seconds) within +-w of the lag-corrected reference. NaN for no events. */
export function share(times, ref, lag, w) {
  if (!times.length) return NaN;
  let hit = 0;
  for (const t of times) if (nearestDist(ref, t - lag) <= w + EPS) hit++;
  return hit / times.length;
}

/** Random circular shifts of the reference over [minShift, D - minShift], deterministic for a seed. */
export function makeShiftedRefs(ref, durationS, n, seed) {
  const rnd = mulberry32(seed), minShift = Math.min(2, durationS * 0.1), out = [];
  for (let i = 0; i < n; i++) {
    const off = minShift + rnd() * (durationS - 2 * minShift);
    out.push(Float64Array.from(ref, (r) => (r + off) % durationS).sort());
  }
  return out;
}

/** Baseline of the share over shifted references at a fixed lag: {mean, sd, p95}. */
export function baseline(times, shifted, lag, w) {
  const v = shifted.map((r) => share(times, r, lag, w));
  return { mean: mean(v), sd: sd(v), p95: percentile(v, 95) };
}

/** Share at each lag (seconds). */
export const lagCurve = (times, ref, lags, w) => lags.map((l) => share(times, ref, l, w));

/** Index of the best lag after a 3-point moving average (reduces single-lag noise); ties prefer the smaller |lag|. */
export function bestLagIndex(curve, lags) {
  let best = -1, bestV = -1;
  for (let i = 0; i < curve.length; i++) {
    const v = mean(curve.slice(Math.max(0, i - 1), i + 2));
    if (v > bestV + EPS || (Math.abs(v - bestV) <= EPS && Math.abs(lags[i]) < Math.abs(lags[best]))) { best = i; bestV = v; }
  }
  return best;
}

/** Baseline of the best-lag share when the lag is also searched on every shuffle (fair null for "best of all lags"). */
export function baselineBestOfLags(times, shifted, lags, w) {
  const v = shifted.map((r) => {
    const c = lagCurve(times, r, lags, w), i = bestLagIndex(c, lags);
    return mean(c.slice(Math.max(0, i - 1), i + 2));
  });
  return { mean: mean(v), p95: percentile(v, 95) };
}

/** One-line alignment record: observed share, baseline mean/p95, excess over mean. */
export function alignRecord(times, ref, shifted, lag, w) {
  const obs = share(times, ref, lag, w), b = baseline(times, shifted, lag, w);
  return {
    n: times.length, windowMs: Math.round(w * 1000), observed: obs,
    baselineMean: b.mean, baselineP95: b.p95, excess: obs - b.mean, aboveP95: obs > b.p95,
  };
}
