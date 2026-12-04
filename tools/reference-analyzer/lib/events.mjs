// Change-event detection on the brightness and dominant-hue tracks, scene boundaries, and the per-second cap.
import { localThreshold, median } from './stats.mjs';
import { DARK } from './video.mjs';

/**
 * Brightness events: frames where |d luma| is a local maximum above an adaptive threshold
 * (local median + k*sigma over +-windowS) and above an absolute floor.
 * strength = |d| / threshold, so strengths are comparable across cells.
 */
export function brightnessEvents(sig, fps, { floor, k = 4, windowS = 2 }) {
  const n = sig.length, d = new Float64Array(n);
  for (let i = 1; i < n; i++) d[i] = Math.abs(sig[i] - sig[i - 1]);
  const thr = localThreshold(d, Math.round(windowS * fps), k);
  const out = [];
  for (let i = 1; i < n - 1; i++) {
    const th = Math.max(thr[i], floor);
    if (d[i] > th && d[i] >= d[i - 1] && d[i] > d[i + 1]) {
      out.push({ i, t: i / fps, type: sig[i] > sig[i - 1] ? 'rise' : 'fall', strength: d[i] / th });
    }
  }
  return out;
}

/**
 * Hue events: the dominant bucket changed between two lit states and the new bucket persisted for
 * `hold` frames (debounce against compression flicker). A change out of darkness is a brightness event, not a hue event.
 */
export function hueEvents(seq, fps, { hold = 2 } = {}) {
  const out = [];
  let cur = -1;
  for (let i = 0; i < seq.length - hold; i++) {
    const b = seq[i];
    if (b === DARK) { cur = -1; continue; }
    if (cur === -1) { cur = b; continue; }
    if (b === cur) continue;
    let stable = true;
    for (let j = 1; j <= hold; j++) if (seq[i + j] !== b) stable = false;
    if (stable) { out.push({ i, t: i / fps, type: 'hue', strength: 1 }); cur = b; }
  }
  return out;
}

/** Merge events within `gap` frames (a hue change and a brightness step of one flash are one event). Keeps the stronger. */
export function mergeEvents(list, gap = 1) {
  const s = [...list].sort((a, b) => a.i - b.i), out = [];
  for (const e of s) {
    const prev = out[out.length - 1];
    if (prev && e.i - prev.i <= gap) { if (e.strength > prev.strength) out[out.length - 1] = e; } else out.push(e);
  }
  return out;
}

/** Onset-like events (a light turning on/up or changing colour). Falling edges are excluded from alignment. */
export const onsetLike = (events) => events.filter((e) => e.type !== 'fall');

/** Gaps between successive events, in seconds. */
export function holdTimes(events) {
  const h = [];
  for (let i = 1; i < events.length; i++) h.push(events[i].t - events[i - 1].t);
  return h;
}

/**
 * Scene boundaries from the global 10-bin colour/dark histogram: L1/2 distance between the mean histogram of
 * the `winS` seconds before and after each frame; boundaries are local maxima above median + k*sigma,
 * at least `minGapS` apart.
 */
export function sceneBoundaries(gHist, frames, fps, { winS = 2, k = 4, minGapS = 3 } = {}) {
  const W = Math.round(winS * fps), dist = new Float64Array(frames);
  const cum = new Float64Array((frames + 1) * 10);
  for (let i = 0; i < frames; i++) for (let b = 0; b < 10; b++) cum[(i + 1) * 10 + b] = cum[i * 10 + b] + gHist[i * 10 + b];
  for (let i = W; i <= frames - W; i++) {
    let s = 0;
    for (let b = 0; b < 10; b++) {
      const before = (cum[i * 10 + b] - cum[(i - W) * 10 + b]) / W, after = (cum[(i + W) * 10 + b] - cum[i * 10 + b]) / W;
      s += Math.abs(after - before);
    }
    dist[i] = s / 2;
  }
  const valid = Array.from(dist.subarray(W, frames - W));
  const med = median(valid), sig = 1.4826 * median(valid.map((v) => Math.abs(v - med)));
  const thr = med + k * sig;
  const cands = [];
  for (let i = W; i < frames - W; i++) {
    if (dist[i] > thr && dist[i] >= dist[i - 1] && dist[i] > dist[i + 1]) cands.push({ i, d: dist[i] });
  }
  cands.sort((a, b) => b.d - a.d);
  const kept = [];
  for (const c of cands) if (kept.every((q) => Math.abs(q.i - c.i) >= minGapS * fps)) kept.push(c);
  kept.sort((a, b) => a.i - b.i);
  return { boundaries: kept.map((c) => c.i / fps), threshold: thr, distMedian: med };
}

/** Keep the `perSec` strongest events in each whole second. Returns {kept, dropped}. */
export function capPerSecond(events, perSec) {
  const bins = new Map();
  for (const e of events) { const k = Math.floor(e.t); (bins.get(k) ?? bins.set(k, []).get(k)).push(e); }
  const kept = [], dropped = [];
  for (const list of bins.values()) {
    list.sort((a, b) => b.strength - a.strength || a.t - b.t);
    kept.push(...list.slice(0, perSec)); dropped.push(...list.slice(perSec));
  }
  const byT = (a, b) => a.t - b.t;
  return { kept: kept.sort(byT), dropped: dropped.sort(byT) };
}
