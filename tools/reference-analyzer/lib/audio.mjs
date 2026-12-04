// Audio analysis in plain JS: spectral-flux onsets, tempo by autocorrelation, local beat grids.
import { localThreshold, mean, median, percentile } from './stats.mjs';

/** Radix-2 in-place complex FFT (forward). Returns transform(re, im). */
export function createFFT(n) {
  const rev = new Uint32Array(n), cosT = new Float64Array(n / 2), sinT = new Float64Array(n / 2);
  const bits = Math.log2(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
    rev[i] = r;
  }
  for (let i = 0; i < n / 2; i++) { cosT[i] = Math.cos((2 * Math.PI * i) / n); sinT[i] = Math.sin((2 * Math.PI * i) / n); }
  return (re, im) => {
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1, step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let j = i, k = 0; j < i + half; j++, k += step) {
          const l = j + half;
          const tre = re[l] * cosT[k] + im[l] * sinT[k];
          const tim = -re[l] * sinT[k] + im[l] * cosT[k];
          re[l] = re[j] - tre; im[l] = im[j] - tim;
          re[j] += tre; im[j] += tim;
        }
      }
    }
  };
}

/**
 * Half-wave-rectified spectral flux of the log-compressed magnitude spectrum (Hann window).
 * times[i] is the time of the change between frame i-1 and i (frame centres, midpoint).
 */
export function spectralFlux(x, sr, { fftSize = 1024, hop = 512 } = {}) {
  const fft = createFFT(fftSize), bins = fftSize / 2;
  const win = Float64Array.from({ length: fftSize }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (fftSize - 1)));
  const nFrames = Math.floor((x.length - fftSize) / hop) + 1;
  const flux = new Float64Array(nFrames), times = new Float64Array(nFrames);
  const re = new Float64Array(fftSize), im = new Float64Array(fftSize), prev = new Float64Array(bins);
  for (let f = 0; f < nFrames; f++) {
    const off = f * hop;
    for (let i = 0; i < fftSize; i++) { re[i] = x[off + i] * win[i]; im[i] = 0; }
    fft(re, im);
    let s = 0;
    for (let k = 1; k < bins; k++) {
      const lm = Math.log1p(Math.hypot(re[k], im[k]));
      if (f > 0) { const d = lm - prev[k]; if (d > 0) s += d; }
      prev[k] = lm;
    }
    flux[f] = f > 0 ? s : 0;
    times[f] = (off + fftSize / 2 - hop / 2) / sr;
  }
  return { flux, times, hopS: hop / sr };
}

/**
 * Adaptive-threshold peak picking: flux above (local median + k*sigma) and a local maximum.
 * Returns [{t, flux}] with a minimum spacing of minGapFrames.
 */
export function detectOnsets({ flux, times, hopS }, { windowS = 1.0, k = 2.0, minGapFrames = 3 } = {}) {
  const half = Math.round(windowS / hopS);
  const thr = localThreshold(flux, half, k);
  const out = [];
  let last = -1e9;
  for (let i = 2; i < flux.length - 2; i++) {
    if (flux[i] <= thr[i]) continue;
    let isMax = true;
    for (let j = i - 2; j <= i + 2; j++) if (flux[j] > flux[i]) isMax = false;
    if (!isMax || i - last < minGapFrames) continue;
    out.push({ t: times[i], flux: flux[i] });
    last = i;
  }
  return out;
}

/** Detrend (subtract 1 s moving mean) and half-wave rectify: the signal used for tempo and beat grids. */
export function onsetStrength({ flux, hopS }) {
  const half = Math.round(0.5 / hopS), n = flux.length, out = new Float64Array(n);
  const cs = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) cs[i + 1] = cs[i] + flux[i];
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - half), b = Math.min(n, i + half + 1);
    out[i] = Math.max(0, flux[i] - (cs[b] - cs[a]) / (b - a));
  }
  return out;
}

/** Gaussian smoothing (sigma in samples) so a beat comb tolerates small timing errors. */
function smooth(x, sigma) {
  const r = Math.ceil(sigma * 3), w = [];
  for (let j = -r; j <= r; j++) w.push(Math.exp(-0.5 * (j / sigma) ** 2));
  const out = new Float64Array(x.length);
  for (let i = 0; i < x.length; i++) {
    let s = 0, ws = 0;
    for (let j = -r; j <= r; j++) { const q = i + j; if (q >= 0 && q < x.length) { s += x[q] * w[j + r]; ws += w[j + r]; } }
    out[i] = s / ws;
  }
  return out;
}

/** Autocorrelation tempo candidates in [minBpm, maxBpm], weighted toward 120 BPM (log-Gaussian, 1 octave sigma). */
export function tempoCandidates(strength, hopS, { minBpm = 70, maxBpm = 180, top = 3 } = {}) {
  const n = strength.length, m = mean(strength);
  const x = Float64Array.from(strength, (v) => v - m);
  const lagMin = Math.floor(60 / maxBpm / hopS) - 1, lagMax = Math.ceil(60 / minBpm / hopS) + 1;
  const ac = new Float64Array(lagMax + 2);
  for (let l = 0; l <= lagMax + 1; l++) {
    let s = 0;
    for (let i = l; i < n; i++) s += x[i] * x[i - l];
    ac[l] = s / (n - l);
  }
  const norm = ac[0] || 1;
  const cands = [];
  for (let l = Math.max(2, lagMin); l <= lagMax; l++) {
    if (!(ac[l] > ac[l - 1] && ac[l] >= ac[l + 1])) continue;
    const a = ac[l - 1], b = ac[l], c = ac[l + 1];
    const off = 0.5 * (a - c) / (a - 2 * b + c || 1); // parabolic interpolation
    const bpm = 60 / ((l + off) * hopS);
    if (bpm < minBpm || bpm > maxBpm) continue;
    const score = (b / norm) * Math.exp(-0.5 * (Math.log2(bpm / 120) / 1.0) ** 2);
    cands.push({ bpm, acf: b / norm, score });
  }
  cands.sort((p, q) => q.score - p.score);
  return cands.slice(0, top);
}

/**
 * Fit a constant-tempo beat grid on [t0, t1): search tempo within +-4% of bpm0 and a phase maximising
 * the mean smoothed onset strength at the grid points. Returns {bpm, phase, score, beats[]}.
 */
function fitGrid(strengthSm, times, hopS, t0, t1, bpm0) {
  const at = (t) => {
    const x = (t - times[0]) / hopS, i = Math.floor(x), f = x - i;
    if (i < 0 || i + 1 >= strengthSm.length) return 0;
    return strengthSm[i] * (1 - f) + strengthSm[i + 1] * f;
  };
  let best = { score: -1 };
  for (let bpm = bpm0 * 0.96; bpm <= bpm0 * 1.04; bpm += 0.25) {
    const period = 60 / bpm;
    for (let ph = 0; ph < period; ph += 0.01) {
      let s = 0, c = 0;
      for (let t = t0 + ph; t < t1; t += period) { s += at(t); c++; }
      if (c && s / c > best.score) best = { score: s / c, bpm, phase: ph };
    }
  }
  const beats = [];
  for (let t = t0 + best.phase; t < t1; t += 60 / best.bpm) beats.push(t);
  return { ...best, t0, t1, beats };
}

/**
 * Beat grids from the flux: one global grid (single tempo estimate, phase fitted on the whole clip) and
 * a local grid refit in segments of segS seconds (a dance mix can change tempo between songs).
 */
export function beatGrids(flux, durationS, { segS = 20 } = {}) {
  const strength = onsetStrength(flux), sm = smooth(strength, 1.0);
  const global = tempoCandidates(strength, flux.hopS);
  const gFit = fitGrid(sm, flux.times, flux.hopS, 0, durationS, global[0].bpm);
  const local = [];
  const nSeg = Math.max(1, Math.floor(durationS / segS));
  for (let s = 0; s < nSeg; s++) {
    const t0 = s * segS, t1 = s === nSeg - 1 ? durationS : t0 + segS;
    const a = Math.floor((t0 - flux.times[0]) / flux.hopS), b = Math.ceil((t1 - flux.times[0]) / flux.hopS);
    const seg = strength.subarray(Math.max(0, a), Math.min(strength.length, b));
    const c = tempoCandidates(seg, flux.hopS);
    if (!c.length) continue;
    local.push(fitGrid(sm, flux.times, flux.hopS, t0, t1, c[0].bpm));
  }
  return { tempoCandidates: global, globalGrid: gFit, localGrids: local };
}

/** Dominant inter-onset interval: mode of a 10 ms histogram (3-bin smoothed) of consecutive onset gaps. */
export function ioiStats(onsets) {
  const gaps = [];
  for (let i = 1; i < onsets.length; i++) gaps.push(onsets[i].t - onsets[i - 1].t);
  const binMs = 10, maxMs = 2000, h = new Float64Array(maxMs / binMs);
  for (const g of gaps) { const b = Math.floor((g * 1000) / binMs); if (b < h.length) h[b]++; }
  const s = h.map((_, i) => (h[i - 1] || 0) + h[i] + (h[i + 1] || 0));
  const peaks = [];
  for (let i = 1; i < s.length - 1; i++) if (s[i] > 0 && s[i] >= s[i - 1] && s[i] > s[i + 1]) peaks.push({ ms: i * binMs + binMs / 2, count: s[i] });
  peaks.sort((a, b) => b.count - a.count);
  return {
    modeMs: peaks[0]?.ms ?? null,
    topPeaksMs: peaks.slice(0, 3).map((p) => p.ms),
    medianGapMs: median(gaps) * 1000,
    p10GapMs: percentile(gaps, 10) * 1000,
    p90GapMs: percentile(gaps, 90) * 1000,
  };
}
