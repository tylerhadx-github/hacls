/**
 * Pulse extractor (Pulse Lock, Slice 1): find the dominant repeating pulse or bar ostinato of one song section
 * from the analyzer's onsets, so later slices can flash lights on the notes a viewer hears.
 *
 * Pure and deterministic: no Vue, no stores, no clock, no `Math.random`, no input mutation. Same input, same output.
 *
 * Input data model (existing types, nothing parallel):
 *   - onsets: `AudioOnset` (`time`, `strength` 0-100, `pitchHz`) from `models.ts`. Imported `TimingMark`s fit too
 *     (only `time` is required). Optional `bassStrength` / `midStrength` / `highStrength` (0-100) are read when
 *     present (backend band-specific onsets, a later slice); absent, the broadband `strength` is used.
 *   - section: anything with `startTime` / `endTime` (a `ShowSection` from `songStructure.ts`).
 *   - beatGrid: beat times in seconds, the result of `beatGrid()` in `songStructure.ts`.
 *
 * Algorithm (per section):
 *   1. Filter onsets to the section; keep the ones strong enough (absolute and relative to the section p90);
 *      with a band selected and band fields present, keep the ones whose share of that band is >= 0.35.
 *   2. Pairwise inter-onset-interval histogram (next 4 onsets, 10 ms bins, triangular smoothing) proposes interval
 *      peaks; multiples of them, and 1-8 beats of the beat grid / bpm, are candidate bar (pattern) periods.
 *   3. Every candidate period is refined to sub-millisecond precision by scanning a harmonic phase-coherence score,
 *      so a section a minute long stays phase-locked even when the stated bpm is a little off.
 *   4. Onsets are folded onto the bar. Clusters of folded onsets that recur in >= 60% of the bars that have any
 *      onsets, and beat the chance level for that onset density, are the pattern. The pattern is quantised to the
 *      coarsest bar grid that explains it (3/4 or 4/4 style bars, 1, 2 or 4 slots per beat).
 *   5. Pulse times are the locked grid slots, shifted by the median phase error of the matched onsets and tracked
 *      per bar (so detector jitter and slow drift do not show), emitted only where onsets support the pattern:
 *      missing onsets are filled in, stray onsets are ignored, nothing is invented outside the music.
 *   6. Candidates are scored by F1 (pulses matched by an onset, onset weight covered by pulses). Below the
 *      confidence floor the section falls back to the beat grid (`beatgrid`), or `none` when there is no grid.
 *   7. The result is clamped to the hardware limits: at most `maxRate` pulses in any 1 s window and no two pulses
 *      closer than `minGap`. Weakest pattern slots go first, then whole bars are skipped (half-time).
 */
import type { AudioOnset } from '../types/models';
import type { ShowSection } from './songStructure';

export type PulseBand = 'all' | 'bass' | 'mid' | 'high';
export type PulseSource = 'ostinato' | 'beatgrid' | 'none';

/**
 * One onset. `AudioOnset` and imported `TimingMark`s are both accepted. The band fields are what the backend will
 * add in a later slice; they are optional and the extractor works without them.
 */
export type PulseOnset = Pick<AudioOnset, 'time'> &
  Partial<Pick<AudioOnset, 'strength' | 'pitchHz' | 'pitchConfidence'>> & {
    bassStrength?: number;
    midStrength?: number;
    highStrength?: number;
  };

export type PulseSection = Pick<ShowSection, 'startTime' | 'endTime'>;

export interface PulseOptions {
  /** Song tempo hint (backend `bpm`). Optional: the onsets decide when it is wrong or missing. */
  bpm?: number;
  /** Most pulses allowed in any 1 s window (the plan's 4 Hz hardware cap). */
  maxRate?: number;
  /** No two pulses closer than this, seconds. Default 0.15 keeps a 152 BPM eighth-note pair (0.197 s) intact. */
  minGap?: number;
  /** Which band's strength to follow when the onsets carry band fields. */
  band?: PulseBand;
  /** Onset-to-pulse match window, seconds. */
  tolerance?: number;
  /** Lock confidence (F1, 0-1) needed to trust the onsets over the beat grid. */
  minConfidence?: number;
  /** Fewest usable onsets in the section. */
  minOnsets?: number;
  /** Fewest bars (that contain onsets) to judge a repeating pattern on. */
  minBars?: number;
  /** Share of those bars a pattern slot must be hit in. */
  minRecurrence?: number;
  /** Absolute onset strength floor (0-100). */
  minStrength?: number;
  /** Onset strength floor relative to the section's p90 strength. */
  minRelStrength?: number;
  /** Slots per beat to quantise on (1 = quarter, 2 = eighth, 4 = sixteenth). */
  subdivisions?: number[];
  /** Beats per bar to try (3 and 4 are the bars of interest; 1 and 2 cover a steady pulse). */
  meters?: number[];
}

export const PULSE_DEFAULTS = {
  maxRate: 4,
  minGap: 0.15,
  band: 'all' as PulseBand,
  tolerance: 0.035,
  minConfidence: 0.55,
  minOnsets: 8,
  minBars: 4,
  minRecurrence: 0.6,
  minStrength: 8,
  minRelStrength: 0.25,
  subdivisions: [1, 2, 4],
  meters: [3, 4, 2, 1]
} as const;

/** Where the pattern sits on a bar grid. `pattern` indexes `barsPerPattern * slotsPerBar` slots from `origin`. */
export interface PulseGrid {
  beatsPerBar: number;
  /** Slots per beat. */
  subdivision: number;
  slotsPerBar: number;
  slotSeconds: number;
  barSeconds: number;
  /** 1 normally; 2+ when whole bars were skipped to respect the rate cap. */
  barsPerPattern: number;
  /** Time of slot 0 of the first bar, seconds (may be before the first pulse). */
  origin: number;
}

export interface PulseResult {
  source: PulseSource;
  /** Seconds between repeats of the pattern (the bar, or the phrase when bars were skipped). 0 for `none`. */
  period: number;
  /** Slot indices (ascending) inside one period: grid positions within the bar or phrase. */
  pattern: number[];
  grid: PulseGrid | null;
  /** Lock quality, 0-1 (F1 of pulses against onsets). For `beatgrid` it is the best rejected lock. */
  confidence: number;
  /** Pulse times in seconds, ascending, inside the section, within the rate limits. */
  times: number[];
  /** True when the rate limits removed pulses. */
  clamped: boolean;
  /** Short explanation of the outcome, for logs and the UI. */
  reason: string;
  stats: { onsetsUsed: number; barsUsed: number; matchedOnsets: number; candidates: number };
}

/** True when `times` (ascending) hold at most `maxRate` pulses in any 1 s window and no gap under `minGap`. */
export function satisfiesPulseRate(times: readonly number[], maxRate: number = PULSE_DEFAULTS.maxRate, minGap: number = PULSE_DEFAULTS.minGap): boolean {
  const allowed = Math.max(1, Math.floor(maxRate + 1e-9));
  let windowStart = 0;
  for (let i = 0; i < times.length; i++) {
    if (i > 0 && times[i] - times[i - 1] < minGap - 1e-9) return false;
    while (times[i] - times[windowStart] >= 1 - 1e-9) windowStart++;
    if (i - windowStart + 1 > allowed) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------------------------------------------
// small numeric helpers

const TWO_PI = Math.PI * 2;
const EPS = 1e-9;
const round3 = (value: number): number => Math.round(value * 1000) / 1000;
const mod = (value: number, divisor: number): number => ((value % divisor) + divisor) % divisor;
const clamp = (value: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, value));
const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function weightedMedian(values: number[], weights: number[]): number {
  const order = values.map((_, i) => i).sort((a, b) => values[a] - values[b] || a - b);
  const total = weights.reduce((sum, w) => sum + w, 0);
  let acc = 0;
  for (const i of order) {
    acc += weights[i];
    if (acc >= total / 2) return values[i];
  }
  return values[order[order.length - 1]];
}

// ---------------------------------------------------------------------------------------------------------------
// onsets

interface Note {
  /** Absolute time, seconds. */
  t: number;
  /** Relative weight, 0-1.5 (strength over the section p90). */
  w: number;
}

type ResolvedOptions = Required<Omit<PulseOptions, 'bpm'>> & { bpm: number };

function resolveOptions(options: PulseOptions): ResolvedOptions {
  const num = (value: number | undefined, fallback: number, min: number, max: number) =>
    isFiniteNumber(value) ? clamp(value, min, max) : fallback;
  const list = (value: number[] | undefined, fallback: readonly number[]) => {
    const cleaned = (value ?? []).filter(v => isFiniteNumber(v) && v >= 1 && v <= 16).map(Math.round);
    return cleaned.length > 0 ? [...new Set(cleaned)] : [...fallback];
  };
  return {
    bpm: isFiniteNumber(options.bpm) && options.bpm >= 30 && options.bpm <= 300 ? options.bpm : 0,
    maxRate: num(options.maxRate, PULSE_DEFAULTS.maxRate, 0.5, 20),
    minGap: num(options.minGap, PULSE_DEFAULTS.minGap, 0.02, 2),
    band: options.band === 'bass' || options.band === 'mid' || options.band === 'high' ? options.band : 'all',
    tolerance: num(options.tolerance, PULSE_DEFAULTS.tolerance, 0.005, 0.1),
    minConfidence: num(options.minConfidence, PULSE_DEFAULTS.minConfidence, 0, 1),
    minOnsets: Math.round(num(options.minOnsets, PULSE_DEFAULTS.minOnsets, 3, 1000)),
    minBars: Math.round(num(options.minBars, PULSE_DEFAULTS.minBars, 2, 1000)),
    minRecurrence: num(options.minRecurrence, PULSE_DEFAULTS.minRecurrence, 0.2, 1),
    minStrength: num(options.minStrength, PULSE_DEFAULTS.minStrength, 0, 100),
    minRelStrength: num(options.minRelStrength, PULSE_DEFAULTS.minRelStrength, 0, 1),
    subdivisions: list(options.subdivisions, PULSE_DEFAULTS.subdivisions).sort((a, b) => a - b),
    meters: list(options.meters, PULSE_DEFAULTS.meters)
  };
}

/** Onset value on a 0-100 scale for the chosen band, or null when the onset must be ignored for that band. */
function onsetValue(onset: PulseOnset, band: PulseBand): number | null {
  const broadband = isFiniteNumber(onset.strength) ? Math.max(0, onset.strength) : 100;
  if (band === 'all') return broadband;
  const { bassStrength, midStrength, highStrength } = onset;
  if (!isFiniteNumber(bassStrength) || !isFiniteNumber(midStrength) || !isFiniteNumber(highStrength)) return broadband;
  const bass = Math.max(0, bassStrength);
  const mid = Math.max(0, midStrength);
  const high = Math.max(0, highStrength);
  const wanted = band === 'bass' ? bass : band === 'mid' ? mid : high;
  const share = wanted / Math.max(1, bass + mid + high);
  // Keep when the chosen band dominates (>= 35% share) OR is independently strong (>= 65, e.g. full-band downbeats).
  return share >= 0.35 || wanted >= 65 ? wanted : null;
}

const DUPLICATE_GAP = 0.03;

function prepareNotes(onsets: readonly PulseOnset[], start: number, end: number, opts: ResolvedOptions): Note[] {
  const raw: Array<{ t: number; v: number }> = [];
  for (const onset of onsets) {
    if (!onset || !isFiniteNumber(onset.time) || onset.time < start || onset.time >= end) continue;
    const v = onsetValue(onset, opts.band);
    if (v === null || !(v >= opts.minStrength)) continue;
    raw.push({ t: onset.time, v });
  }
  raw.sort((a, b) => a.t - b.t || b.v - a.v);
  // Detector double hits: keep the stronger of two onsets closer than DUPLICATE_GAP.
  const merged: Array<{ t: number; v: number }> = [];
  for (const item of raw) {
    const last = merged[merged.length - 1];
    if (last && item.t - last.t < DUPLICATE_GAP) {
      if (item.v > last.v) merged[merged.length - 1] = item;
    } else {
      merged.push(item);
    }
  }
  if (merged.length === 0) return [];
  const sortedValues = merged.map(m => m.v).sort((a, b) => a - b);
  const p90 = Math.max(1, sortedValues[Math.floor(0.9 * (sortedValues.length - 1))]);
  const notes: Note[] = [];
  for (const item of merged) {
    const rel = item.v / p90;
    if (rel >= opts.minRelStrength) notes.push({ t: item.t, w: Math.min(1.5, rel) });
  }
  return notes;
}

// ---------------------------------------------------------------------------------------------------------------
// candidate periods

const IOI_MIN = 0.1;
const IOI_MAX = 1.6;
const IOI_BIN = 0.01;
const PERIOD_MIN = 0.15;
const PERIOD_MAX = 6;

/** Strongest peaks of the pairwise inter-onset-interval histogram, seconds, strongest first. */
function ioiPeaks(notes: Note[]): number[] {
  const bins = Math.ceil((IOI_MAX - IOI_MIN) / IOI_BIN) + 1;
  const hist = new Float64Array(bins);
  for (let i = 0; i < notes.length; i++) {
    for (let j = i + 1; j < notes.length && j <= i + 4; j++) {
      const dt = notes[j].t - notes[i].t;
      if (dt < IOI_MIN) continue;
      if (dt > IOI_MAX) break;
      const weight = notes[i].w * notes[j].w;
      const pos = (dt - IOI_MIN) / IOI_BIN;
      for (let b = Math.max(0, Math.floor(pos) - 2); b <= Math.min(bins - 1, Math.floor(pos) + 3); b++) {
        hist[b] += weight * Math.max(0, 1 - Math.abs(b - pos) / 2.5);
      }
    }
  }
  let top = 0;
  for (let b = 0; b < bins; b++) top = Math.max(top, hist[b]);
  if (top <= 0) return [];
  const peaks: Array<{ bin: number; value: number }> = [];
  for (let b = 0; b < bins; b++) {
    const value = hist[b];
    if (value < top * 0.2) continue;
    if ((b > 0 && hist[b - 1] > value) || (b < bins - 1 && hist[b + 1] > value)) continue;
    peaks.push({ bin: b, value });
  }
  peaks.sort((a, b) => b.value - a.value || a.bin - b.bin);
  const chosen: number[] = [];
  const taken: number[] = [];
  for (const peak of peaks) {
    if (taken.some(bin => Math.abs(bin - peak.bin) <= 3)) continue;
    taken.push(peak.bin);
    let sum = 0;
    let moment = 0;
    for (let b = Math.max(0, peak.bin - 2); b <= Math.min(bins - 1, peak.bin + 2); b++) {
      sum += hist[b];
      moment += hist[b] * b;
    }
    chosen.push(IOI_MIN + IOI_BIN * (moment / sum));
    if (chosen.length >= 6) break;
  }
  return chosen;
}

function candidatePeriods(notes: Note[], beatPeriod: number): number[] {
  const raw: number[] = [];
  for (const tau of ioiPeaks(notes)) {
    for (let k = 1; k <= 8; k++) raw.push(tau * k);
  }
  if (beatPeriod > 0) {
    for (const m of [1, 2, 3, 4, 6, 8]) raw.push(beatPeriod * m);
  }
  const sorted = raw.filter(p => p >= PERIOD_MIN && p <= PERIOD_MAX).sort((a, b) => a - b);
  const unique: number[] = [];
  for (const p of sorted) {
    if (unique.length === 0 || p / unique[unique.length - 1] - 1 >= 0.02) unique.push(p);
  }
  return unique;
}

/** Weighted harmonic phase coherence of onset times folded on period `p` (higher = more repeating). */
function periodEnergy(x: number[], w: number[], p: number, harmonics: number): number {
  const c = new Float64Array(harmonics);
  const s = new Float64Array(harmonics);
  let total = 0;
  for (let i = 0; i < x.length; i++) {
    const theta = (TWO_PI * x[i]) / p;
    const cosT = Math.cos(theta);
    const sinT = Math.sin(theta);
    let re = cosT;
    let im = sinT;
    for (let h = 0; h < harmonics; h++) {
      c[h] += w[i] * re;
      s[h] += w[i] * im;
      const nextRe = re * cosT - im * sinT;
      im = re * sinT + im * cosT;
      re = nextRe;
    }
    total += w[i];
  }
  let energy = 0;
  for (let h = 0; h < harmonics; h++) energy += (c[h] * c[h] + s[h] * s[h]) / (h + 1);
  return energy / Math.max(EPS, total * total);
}

/** Refine a candidate period by scanning the coherence score around it (coarse pass, then fine pass, then parabola). */
function refinePeriod(x: number[], w: number[], p0: number, span: number): number {
  const half = 0.03 * p0;
  const step1 = clamp((0.35 * p0 * p0) / (3 * span), 0.0002, half / 2);
  let bestP = p0;
  let bestE = -1;
  for (let p = p0 - half; p <= p0 + half + 1e-12; p += step1) {
    const e = periodEnergy(x, w, p, 3);
    if (e > bestE + 1e-12) {
      bestE = e;
      bestP = p;
    }
  }
  const step2 = clamp((0.35 * bestP * bestP) / (8 * span), 0.00005, Math.max(0.00005, step1 / 2));
  const centre = bestP;
  const energies: Array<{ p: number; e: number }> = [];
  for (let p = centre - 2 * step1; p <= centre + 2 * step1 + 1e-12; p += step2) {
    energies.push({ p, e: periodEnergy(x, w, p, 8) });
  }
  let bi = 0;
  for (let i = 1; i < energies.length; i++) if (energies[i].e > energies[bi].e + 1e-12) bi = i;
  let refined = energies[bi].p;
  if (bi > 0 && bi < energies.length - 1) {
    const a = energies[bi - 1].e;
    const b = energies[bi].e;
    const c = energies[bi + 1].e;
    const denom = a - 2 * b + c;
    if (denom < -1e-12) refined += clamp((0.5 * (a - c)) / denom, -1, 1) * step2;
  }
  return refined;
}

// ---------------------------------------------------------------------------------------------------------------
// candidate evaluation

interface Pulse {
  t: number;
  slot: number;
  bar: number;
  w: number;
}

interface Candidate {
  period: number;
  beatsPerBar: number;
  subdivision: number;
  slots: number;
  slotSeconds: number;
  /** Slot -> mean matched onset weight per bar (used to rank slots when the rate cap needs thinning). */
  slotWeights: Map<number, number>;
  origin: number;
  pulses: Pulse[];
  f1: number;
  matched: number;
  bars: number;
}

interface Cluster {
  members: number[];
  bars: Set<number>;
  weight: number;
  centre: number;
}

const MIN_SLOT_SECONDS = 0.07;
const MIN_CLUSTER_Z = 3;
/** Share of the not-by-chance hits a pattern slot / the pulses must reach: (rate - chance) / (1 - chance). */
const MIN_EXCESS = 0.5;
/** A run of bars with no matched onset is filled in when it is shorter than this (a dropped note or two, not a break). */
const MAX_FILL_SECONDS = 1.5;

/** Greedy one-to-one match of ascending pulse times to ascending onset times. Returns, per pulse, the note index or -1. */
function matchPulses(pulseTimes: number[], noteTimes: number[], tolerance: number): number[] {
  const result = new Array<number>(pulseTimes.length).fill(-1);
  const used = new Uint8Array(noteTimes.length);
  let j = 0;
  for (let i = 0; i < pulseTimes.length; i++) {
    while (j < noteTimes.length && noteTimes[j] < pulseTimes[i] - tolerance) j++;
    let best = -1;
    let bestDist = Infinity;
    for (let k = j; k < noteTimes.length && noteTimes[k] <= pulseTimes[i] + tolerance; k++) {
      if (used[k]) continue;
      const dist = Math.abs(noteTimes[k] - pulseTimes[i]);
      if (dist < bestDist) {
        bestDist = dist;
        best = k;
      }
    }
    if (best >= 0) {
      used[best] = 1;
      result[i] = best;
    }
  }
  return result;
}

function evaluateCandidate(
  notes: Note[],
  x: number[],
  start: number,
  end: number,
  period: number,
  beatReference: number,
  opts: ResolvedOptions
): Candidate | null {
  const n = notes.length;
  const tol = opts.tolerance;

  // Cut the circular fold at its widest empty gap so no cluster straddles the wrap.
  const folded = x.map(v => mod(v, period));
  const order = folded.map((_, i) => i).sort((a, b) => folded[a] - folded[b] || a - b);
  let widest = -1;
  let cutOffset = 0;
  for (let k = 0; k < n; k++) {
    const here = folded[order[k]];
    const next = k + 1 < n ? folded[order[k + 1]] : folded[order[0]] + period;
    if (next - here > widest + 1e-12) {
      widest = next - here;
      cutOffset = mod(here + (next - here) / 2, period);
    }
  }
  const bar = x.map(v => Math.floor((v - cutOffset) / period));
  const v = x.map((value, i) => value - cutOffset - bar[i] * period);

  const populated = new Set(bar);
  const barCount = populated.size;
  if (barCount < opts.minBars) return null;

  // Cluster the folded onsets.
  const byV = v.map((_, i) => i).sort((a, b) => v[a] - v[b] || a - b);
  const clusters: Cluster[] = [];
  let current: number[] = [];
  const flush = () => {
    if (current.length === 0) return;
    const values = current.map(i => v[i]);
    const weights = current.map(i => notes[i].w);
    clusters.push({
      members: current,
      bars: new Set(current.map(i => bar[i])),
      weight: weights.reduce((sum, w) => sum + w, 0),
      centre: weightedMedian(values, weights)
    });
    current = [];
  };
  for (const i of byV) {
    if (current.length > 0 && (v[i] - v[current[current.length - 1]] > tol || v[i] - v[current[0]] > 2 * tol)) flush();
    current.push(i);
  }
  flush();

  // Keep clusters that recur in enough bars and beat chance for this onset density.
  const density = n / (barCount * period);
  const chance = Math.min(0.98, 1 - Math.exp(-density * 2 * tol));
  const active = clusters.filter(cluster => {
    const hits = cluster.bars.size;
    if (hits / barCount < opts.minRecurrence) return false;
    const z = (hits - barCount * chance) / Math.sqrt(barCount * chance * (1 - chance) + 0.25);
    const excess = (hits / barCount - chance) / (1 - chance);
    return z >= MIN_CLUSTER_Z && excess >= MIN_EXCESS;
  });
  if (active.length === 0) return null;

  // Coarsest bar grid that explains the pattern.
  interface GridFit { m: number; d: number; slots: number; slot: number; g0: number; fit: number; refDist: number }
  const fits: GridFit[] = [];
  const totalWeight = active.reduce((sum, c) => sum + c.weight, 0);
  for (const m of opts.meters) {
    for (const d of opts.subdivisions) {
      const slots = m * d;
      const slot = period / slots;
      if (slot < MIN_SLOT_SECONDS) continue;
      let sumCos = 0;
      let sumSin = 0;
      for (const cluster of active) {
        sumCos += cluster.weight * Math.cos((TWO_PI * cluster.centre) / slot);
        sumSin += cluster.weight * Math.sin((TWO_PI * cluster.centre) / slot);
      }
      const g0 = mod((Math.atan2(sumSin, sumCos) / TWO_PI) * slot, slot);
      const gridTol = Math.min(0.025, 0.3 * slot);
      let fitting = 0;
      for (const cluster of active) {
        const resid = cluster.centre - g0 - slot * Math.round((cluster.centre - g0) / slot);
        if (Math.abs(resid) <= gridTol) fitting += cluster.weight;
      }
      const beat = period / m;
      fits.push({ m, d, slots, slot, g0, fit: fitting / totalWeight, refDist: Math.abs(Math.log2(beat / beatReference)) });
    }
  }
  const good = fits.filter(f => f.fit >= 0.95);
  const pool = good.length > 0 ? good : fits.filter(f => f.fit >= 0.7);
  if (pool.length === 0) return null;
  pool.sort((a, b) => (good.length > 0 ? a.slots - b.slots : b.fit - a.fit) || a.refDist - b.refDist || a.m - b.m || a.d - b.d);
  const grid = pool[0];
  const { slots, slot } = grid;
  let g0 = grid.g0;

  // Quantise the clusters to slots.
  const slotWeight = new Map<number, number>();
  for (const cluster of active) {
    const k = mod(Math.round((cluster.centre - g0) / slot), slots);
    slotWeight.set(k, (slotWeight.get(k) ?? 0) + cluster.weight);
  }
  // Slot 0 is the first slot of the pattern after the widest empty stretch (the pattern's own downbeat).
  const lowest = Math.min(...slotWeight.keys());
  if (lowest > 0) {
    g0 += lowest * slot;
    for (const [k, weight] of [...slotWeight]) {
      slotWeight.delete(k);
      slotWeight.set(k - lowest, weight);
    }
  }
  const patternSlots = [...slotWeight.keys()].sort((a, b) => a - b);

  // Match every onset to the nearest pattern slot; the median residual is the true phase of the grid.
  interface Match { idx: number; bar: number; r: number }
  const matches: Match[] = [];
  for (let i = 0; i < n; i++) {
    const q = Math.round((v[i] - g0) / slot);
    const k = mod(q, slots);
    if (!slotWeight.has(k)) continue;
    const r = v[i] - g0 - q * slot;
    if (Math.abs(r) > tol) continue;
    matches.push({ idx: i, bar: bar[i] + Math.floor(q / slots), r });
  }
  if (matches.length === 0) return null;
  const globalShift = median(matches.map(m => m.r));
  g0 += globalShift;
  for (const m of matches) m.r -= globalShift;

  // Per-bar phase tracking: median residual of the matches within 3 bars either side (needs >= 3 matches).
  const residualsByBar = new Map<number, number[]>();
  for (const m of matches) {
    const list = residualsByBar.get(m.bar);
    if (list) list.push(m.r);
    else residualsByBar.set(m.bar, [m.r]);
  }
  const bars = [...residualsByBar.keys()];
  const firstBar = Math.min(...bars);
  const lastBar = Math.max(...bars);
  const offsetOf = (b: number): number => {
    const window: number[] = [];
    for (let k = b - 3; k <= b + 3; k++) {
      const list = residualsByBar.get(k);
      if (list) window.push(...list);
    }
    return window.length >= 3 ? clamp(median(window), -tol, tol) : 0;
  };

  // Bars that carry the pattern. A short run of bars without a matched onset (dropped notes) between two carrying
  // bars is filled in; a longer one is a real break and gets no pulses.
  const carrying = new Set(bars);
  const sortedBars = [...bars].sort((a, b) => a - b);
  for (let i = 1; i < sortedBars.length; i++) {
    const before = sortedBars[i - 1];
    const after = sortedBars[i];
    if (after - before > 1 && (after - before) * period <= MAX_FILL_SECONDS + EPS) {
      for (let b = before + 1; b < after; b++) carrying.add(b);
    }
  }
  const matchedTimes = matches.map(m => notes[m.idx].t);
  const firstMatched = Math.min(...matchedTimes);
  const lastMatched = Math.max(...matchedTimes);

  const origin = start + cutOffset + g0;
  const pulses: Pulse[] = [];
  for (let b = firstBar; b <= lastBar; b++) {
    if (!carrying.has(b)) continue;
    const offset = offsetOf(b);
    for (const k of patternSlots) {
      const t = round3(origin + b * period + k * slot + offset);
      if (t < start || t >= end) continue;
      if (t < firstMatched - tol || t > lastMatched + tol) continue;
      pulses.push({ t, slot: k, bar: b, w: 0 });
    }
  }
  pulses.sort((a, b) => a.t - b.t);
  if (pulses.length === 0) return null;

  // Score against the onsets.
  const noteTimes = notes.map(note => note.t);
  const link = matchPulses(pulses.map(p => p.t), noteTimes, tol);
  let matchedPulses = 0;
  let coveredWeight = 0;
  let allWeight = 0;
  for (const note of notes) allWeight += note.w;
  link.forEach((noteIndex, i) => {
    if (noteIndex < 0) return;
    matchedPulses++;
    pulses[i].w = notes[noteIndex].w;
    coveredWeight += notes[noteIndex].w;
  });
  const precision = matchedPulses / pulses.length;
  // Pulses that match onsets no better than the onset density would by chance are not evidence of a pattern.
  if ((precision - chance) / (1 - chance) < MIN_EXCESS) return null;
  const recall = coveredWeight / Math.max(EPS, allWeight);
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;

  const perSlot = new Map<number, { sum: number; count: number }>();
  for (const pulse of pulses) {
    const entry = perSlot.get(pulse.slot) ?? { sum: 0, count: 0 };
    entry.sum += pulse.w;
    entry.count++;
    perSlot.set(pulse.slot, entry);
  }
  const slotWeights = new Map<number, number>();
  perSlot.forEach((entry, k) => slotWeights.set(k, entry.sum / entry.count));

  return {
    period,
    beatsPerBar: grid.m,
    subdivision: grid.d,
    slots,
    slotSeconds: slot,
    slotWeights,
    origin,
    pulses,
    f1,
    matched: matchedPulses,
    bars: barCount
  };
}

// ---------------------------------------------------------------------------------------------------------------
// rate clamp

interface ClampOutcome {
  pulses: Pulse[];
  /** Bars per pattern repeat (>1 when whole bars were skipped). */
  stride: number;
  /** First bar index kept in phase with the stride. */
  strideOrigin: number;
  clamped: boolean;
}

function enforceRate(pulses: Pulse[], maxRate: number, minGap: number): Pulse[] {
  const allowed = Math.max(1, Math.floor(maxRate + 1e-9));
  const kept: Pulse[] = [];
  for (const pulse of pulses) {
    const last = kept[kept.length - 1];
    if (last && pulse.t - last.t < minGap - 1e-9) continue;
    let inWindow = 1;
    for (let k = kept.length - 1; k >= 0 && pulse.t - kept[k].t < 1 - 1e-9; k--) inWindow++;
    if (inWindow > allowed) continue;
    kept.push(pulse);
  }
  return kept;
}

/**
 * Bring pulses within `maxRate` / `minGap`: drop the weakest pattern slot (off-beat first on ties) while the
 * pattern still has more than one slot, then skip whole bars (half-time, third-time, ...), then (last resort)
 * drop pulses one by one in time order. Keeps the rhythm periodic instead of thinning at random.
 */
function clampPulses(source: Pulse[], slotWeights: Map<number, number>, subdivision: number, opts: ResolvedOptions): ClampOutcome {
  const ok = (list: Pulse[]) => satisfiesPulseRate(list.map(p => p.t), opts.maxRate, opts.minGap);
  let pulses = source;
  if (ok(pulses)) return { pulses, stride: 1, strideOrigin: 0, clamped: false };

  const slots = [...new Set(pulses.map(p => p.slot))];
  const rank = (slot: number) => slotWeights.get(slot) ?? 0;
  while (slots.length > 1 && !ok(pulses)) {
    slots.sort((a, b) => rank(a) - rank(b) || Number(a % subdivision === 0) - Number(b % subdivision === 0) || b - a);
    const drop = slots.shift() as number;
    pulses = pulses.filter(p => p.slot !== drop);
  }
  if (ok(pulses)) return { pulses, stride: 1, strideOrigin: 0, clamped: true };

  const firstBar = pulses.length > 0 ? pulses[0].bar : 0;
  for (let stride = 2; stride <= 8; stride++) {
    let bestPhase = 0;
    let bestWeight = -1;
    for (let phase = 0; phase < stride; phase++) {
      const weight = pulses.filter(p => mod(p.bar - firstBar, stride) === phase).reduce((sum, p) => sum + p.w + 1e-3, 0);
      if (weight > bestWeight + 1e-12) {
        bestWeight = weight;
        bestPhase = phase;
      }
    }
    const strided = pulses.filter(p => mod(p.bar - firstBar, stride) === bestPhase);
    if (ok(strided)) return { pulses: strided, stride, strideOrigin: firstBar + bestPhase, clamped: true };
  }
  return { pulses: enforceRate(pulses, opts.maxRate, opts.minGap), stride: 1, strideOrigin: 0, clamped: true };
}

// ---------------------------------------------------------------------------------------------------------------
// public API

const emptyStats = { onsetsUsed: 0, barsUsed: 0, matchedOnsets: 0, candidates: 0 };

function none(reason: string, confidence = 0, stats = emptyStats): PulseResult {
  return { source: 'none', period: 0, pattern: [], grid: null, confidence, times: [], clamped: false, reason, stats };
}

function beatsInSection(beatGrid: readonly number[], start: number, end: number): number[] {
  const beats = beatGrid.filter(t => isFiniteNumber(t) && t >= start && t < end).sort((a, b) => a - b);
  const result: number[] = [];
  for (const t of beats) if (result.length === 0 || t - result[result.length - 1] > EPS) result.push(t);
  return result;
}

function beatPeriodOf(beats: number[], bpm: number): number {
  if (beats.length >= 4) {
    const gaps: number[] = [];
    for (let i = 1; i < beats.length; i++) gaps.push(beats[i] - beats[i - 1]);
    const typical = median(gaps);
    if (typical >= 0.2 && typical <= 2) return typical;
  }
  return bpm > 0 ? 60 / bpm : 0;
}

/**
 * Find the dominant repeating pulse of one section.
 *
 * @param onsets   Detected notes (`AudioAnalysisResult.onsets`, or imported timing). Not modified.
 * @param section  The section to analyse; only onsets and beats inside `[startTime, endTime)` are used.
 * @param beatGrid Beat times for the song (from `beatGrid()`); the fallback when the onsets show no pattern.
 * @param options  See `PulseOptions`.
 */
export function extractPulse(
  onsets: readonly PulseOnset[],
  section: PulseSection,
  beatGrid: readonly number[] = [],
  options: PulseOptions = {}
): PulseResult {
  const opts = resolveOptions(options);
  const start = section?.startTime;
  const end = section?.endTime;
  if (!isFiniteNumber(start) || !isFiniteNumber(end) || end - start <= 0) return none('The section has no usable time range.');

  const notes = prepareNotes(onsets ?? [], start, end, opts);
  const beats = beatsInSection(beatGrid ?? [], start, end);
  const beatPeriod = beatPeriodOf(beats, opts.bpm);

  const candidates: Candidate[] = [];
  let bestRejected = 0;
  let evaluated = 0;
  if (notes.length >= opts.minOnsets) {
    const x = notes.map(note => note.t - start);
    const w = notes.map(note => note.w);
    const span = Math.max(1, x[x.length - 1] - x[0]);
    const refined = candidatePeriods(notes, beatPeriod)
      .map(p => refinePeriod(x, w, p, span))
      .sort((a, b) => a - b);
    const periods: number[] = [];
    for (const p of refined) if (periods.length === 0 || p / periods[periods.length - 1] - 1 >= 0.004) periods.push(p);
    for (const p of periods) {
      const candidate = evaluateCandidate(notes, x, start, end, p, beatPeriod > 0 ? beatPeriod : 0.5, opts);
      evaluated++;
      if (!candidate) continue;
      bestRejected = Math.max(bestRejected, candidate.f1);
      if (candidate.matched >= Math.max(4, opts.minBars + 2) && candidate.f1 >= opts.minConfidence) candidates.push(candidate);
    }
  }
  const stats = { onsetsUsed: notes.length, barsUsed: 0, matchedOnsets: 0, candidates: evaluated };

  if (candidates.length > 0) {
    // Best F1; among near-ties the shortest period (the simplest pattern, not a 2-bar repeat of it).
    const bestF1 = Math.max(...candidates.map(c => c.f1));
    const chosen = candidates
      .filter(c => c.f1 >= bestF1 - 0.03)
      .sort((a, b) => a.period - b.period || a.slots - b.slots)[0];
    const outcome = clampPulses(chosen.pulses, chosen.slotWeights, chosen.subdivision, opts);
    const kept = outcome.pulses;
    if (kept.length > 0) {
      const slotsPerBar = chosen.slots;
      const firstBar = outcome.stride > 1 ? outcome.strideOrigin : 0;
      const pattern = [...new Set(kept.map(p => mod(p.bar - firstBar, outcome.stride) * slotsPerBar + p.slot))].sort((a, b) => a - b);
      return {
        source: 'ostinato',
        period: round3(chosen.period * outcome.stride),
        pattern,
        grid: {
          beatsPerBar: chosen.beatsPerBar,
          subdivision: chosen.subdivision,
          slotsPerBar,
          slotSeconds: round3(chosen.slotSeconds),
          barSeconds: round3(chosen.period),
          barsPerPattern: outcome.stride,
          origin: round3(chosen.origin + firstBar * chosen.period)
        },
        confidence: round3(chosen.f1),
        times: kept.map(p => round3(p.t)),
        clamped: outcome.clamped,
        reason: outcome.clamped ? 'Locked to a repeating pattern; the rate limit removed some pulses.' : 'Locked to a repeating pattern.',
        stats: { ...stats, barsUsed: chosen.bars, matchedOnsets: chosen.matched }
      };
    }
  }

  // Not enough evidence in the onsets: use the beat grid when there is one, never an invented one.
  const why = notes.length < opts.minOnsets ? `Only ${notes.length} usable onsets.` : 'No repeating pattern in the onsets.';
  const roundedBeats = beats.map(t => round3(t)).filter(t => t >= start && t < end);
  if (roundedBeats.length < 2) return none(`${why} No beat grid in the section.`, round3(bestRejected), stats);
  const gaps = roundedBeats.slice(1).map((t, i) => t - roundedBeats[i]);
  const interval = median(gaps);
  const noteTimes = notes.map(note => note.t);
  const link = matchPulses(roundedBeats, noteTimes, opts.tolerance);
  const pulses: Pulse[] = roundedBeats.map((t, i) => ({ t, slot: 0, bar: i, w: link[i] >= 0 ? notes[link[i]].w : 0 }));
  const outcome = clampPulses(pulses, new Map([[0, 1]]), 1, opts);
  if (outcome.pulses.length === 0) return none(`${why} The beat grid cannot meet the rate limit.`, round3(bestRejected), stats);
  return {
    source: 'beatgrid',
    period: round3(interval * outcome.stride),
    pattern: [0],
    grid: {
      beatsPerBar: 1,
      subdivision: 1,
      slotsPerBar: 1,
      slotSeconds: round3(interval),
      barSeconds: round3(interval),
      barsPerPattern: outcome.stride,
      origin: round3(outcome.pulses[0].t)
    },
    confidence: round3(bestRejected),
    times: outcome.pulses.map(p => round3(p.t)),
    clamped: outcome.clamped,
    reason: `${why} Using the beat grid.`,
    stats
  };
}
