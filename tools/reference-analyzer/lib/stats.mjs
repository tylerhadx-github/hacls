// Small numeric helpers shared by the analyzer scripts. No dependencies.

export const sum = (a) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return s; };
export const mean = (a) => (a.length ? sum(a) / a.length : NaN);

export function sd(a) {
  if (a.length < 2) return 0;
  const m = mean(a);
  let s = 0;
  for (let i = 0; i < a.length; i++) s += (a[i] - m) ** 2;
  return Math.sqrt(s / (a.length - 1));
}

/** Percentile (0..100) with linear interpolation; input need not be sorted. */
export function percentile(a, p) {
  if (!a.length) return NaN;
  const s = Float64Array.from(a).sort();
  const x = (p / 100) * (s.length - 1);
  const lo = Math.floor(x), hi = Math.ceil(x);
  return s[lo] + (s[hi] - s[lo]) * (x - lo);
}
export const median = (a) => percentile(a, 50);

/** Median absolute deviation scaled to approximate a standard deviation. */
export function madSigma(a, med = median(a)) {
  return 1.4826 * median(Array.from(a, (v) => Math.abs(v - med)));
}

/**
 * Adaptive threshold per sample: local median + k * robust sigma over a window of +-half samples.
 * Used for both audio flux and video brightness derivatives.
 */
export function localThreshold(sig, half, k) {
  const n = sig.length, thr = new Float64Array(n);
  const buf = new Float64Array(2 * half + 1), dev = new Float64Array(2 * half + 1);
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - half), b = Math.min(n, i + half + 1), len = b - a;
    for (let j = 0; j < len; j++) buf[j] = sig[a + j];
    const s = buf.subarray(0, len).sort();
    const med = len & 1 ? s[len >> 1] : 0.5 * (s[len / 2 - 1] + s[len / 2]);
    for (let j = 0; j < len; j++) dev[j] = Math.abs(sig[a + j] - med);
    const d = dev.subarray(0, len).sort();
    const mad = len & 1 ? d[len >> 1] : 0.5 * (d[len / 2 - 1] + d[len / 2]);
    thr[i] = med + k * 1.4826 * mad;
  }
  return thr;
}

/** Deterministic PRNG so shuffled baselines are reproducible. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const round = (x, d = 3) => (Number.isFinite(x) ? Math.round(x * 10 ** d) / 10 ** d : null);
