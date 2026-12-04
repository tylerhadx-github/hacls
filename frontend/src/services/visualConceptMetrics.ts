/**
 * Metrics for the `piano_keys` visual concept (ADR-010 section 4.2). Pure: no Vue, no stores, no clock, no randomness.
 * Reads only the cues and the analyzer's onsets, never the planner's own bookkeeping, so it can judge any show.
 *
 *  - Pitch-order correlation: Spearman rank correlation (ties: average ranks) between the pitch of each confident note and
 *    the register (index of the light, lowest register first) of the light that flashed for it. Target `PIANO_KEYS_RHO_TARGET`.
 *  - Key coverage: per section, the share of the stage's registers that played at least one note. Target 100 % with up to 4
 *    lights (ADR-010); with more lights `PIANO_KEYS_COVERAGE_TARGET_MANY` (a Slice 1a choice, the ADR names none).
 *  - Cued share: the share of confident notes that got a flash.
 * A note and a cue match when they are within `toleranceSec` (default 0.06, the sync score's window), one to one, nearest first.
 */
import type { Effect } from '../types/models';
import { isConfidentPitch } from './visualConceptPianoKeys';

/** Spearman rho a pitch-bound keyboard should reach on pitched sections (ADR-010). */
export const PIANO_KEYS_RHO_TARGET = 0.7;
/** Registers-used share a stage of up to `PIANO_KEYS_FULL_COVERAGE_MAX_LIGHTS` lights should reach (ADR-010: 100 %). */
export const PIANO_KEYS_COVERAGE_TARGET = 1;
export const PIANO_KEYS_FULL_COVERAGE_MAX_LIGHTS = 4;
export const PIANO_KEYS_COVERAGE_TARGET_MANY = 0.75;
/** Rho below this means the strips do not follow pitch. */
const RHO_WEAK = 0.4;

export interface PianoKeysMetricOnset {
  time: number;
  pitchHz?: number;
  pitchConfidence?: number;
}

export type PianoKeysMetricCue = Pick<Effect, 'lightId' | 'startTime'> & { parameters: Effect['parameters'] & { visualConcept?: boolean } };

export interface PianoKeysMetricsInput {
  onsets: readonly PianoKeysMetricOnset[];
  /** The show's cues; only flashes of the concept on a stage light are read (`visualConcept` and `pulseFlash`). */
  effects: readonly PianoKeysMetricCue[];
  /** The stage's lights in register order (lowest pitch first). */
  stageLightIds: readonly string[];
  /**
   * Sections to report coverage for (default: the whole window as one). A section may say how it was played: when any section has a
   * `mode`, the headline pitch order (`rhoPitched`) counts only the notes of the sections not played by the band tilt, so the
   * fallback sections (whose strips follow the band, not the pitch) are not compared with the 0.70 target.
   */
  sections?: ReadonlyArray<{ startTime: number; endTime: number; label?: string; mode?: 'pitch' | 'tilt' }>;
  /** Only notes and cues in [from, to) count. Default: everything. */
  from?: number;
  to?: number;
  toleranceSec?: number;
}

export interface PianoKeysSectionCoverage {
  label: string;
  startTime: number;
  endTime: number;
  registers: number;
  registersUsed: number;
  /** Cues of the concept in the section. */
  cues: number;
  /** registersUsed / registers, 0-1. */
  share: number;
}

export interface PianoKeysMetrics {
  registers: number;
  notes: { inWindow: number; confident: number; matched: number; confidentMatched: number; flashes: number };
  /** Spearman rho over the matched confident notes; null when it is undefined (under 3 notes, or one pitch / one light only). */
  rho: number | null;
  rhoNotes: number;
  /** Spearman rho over the notes outside band-tilt sections (equals `rho` when no section says its mode); null when undefined. */
  rhoPitched: number | null;
  rhoPitchedNotes: number;
  /** The number compared with the target: hoPitched when the sections say their mode, else ho. */
  rhoHeadline: number | null;
  /** How many of the given sections were played by pitch and by the band tilt (both 0 when the sections carry no mode). */
  pitchedSections: number;
  tiltSections: number;
  coverage: { sections: PianoKeysSectionCoverage[]; mean: number | null; overall: number; target: number };
  /** Matched confident notes / confident notes, 0-1 (null with no confident note). */
  cuedShare: number | null;
  rhoTarget: number;
  /** rho and coverage both reach their targets. */
  pass: boolean;
  verdict: string;
}

/** Average ranks (1-based, ties share the mean rank). */
export function averageRanks(values: readonly number[]): number[] {
  const order = values.map((value, index) => ({ value, index })).sort((a, b) => a.value - b.value || a.index - b.index);
  const ranks = new Array<number>(values.length);
  let i = 0;
  while (i < order.length) {
    let j = i + 1;
    while (j < order.length && order[j].value === order[i].value) j++;
    const rank = (i + 1 + j) / 2;
    for (let k = i; k < j; k++) ranks[order[k].index] = rank;
    i = j;
  }
  return ranks;
}

/** Spearman rank correlation of two equally long lists; null for fewer than 3 pairs or a list with no variation. */
export function spearman(xs: readonly number[], ys: readonly number[]): number | null {
  const n = Math.min(xs.length, ys.length);
  if (n < 3) return null;
  const rx = averageRanks(xs.slice(0, n));
  const ry = averageRanks(ys.slice(0, n));
  const mx = rx.reduce((s, v) => s + v, 0) / n;
  const my = ry.reduce((s, v) => s + v, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (rx[i] - mx) * (ry[i] - my);
    sxx += (rx[i] - mx) ** 2;
    syy += (ry[i] - my) ** 2;
  }
  if (sxx <= 1e-12 || syy <= 1e-12) return null;
  return sxy / Math.sqrt(sxx * syy);
}

const round3 = (v: number): number => Math.round(v * 1000) / 1000;
const pct = (v: number): string => `${Math.round(v * 100)}%`;

/** Score a show's `piano_keys` cues against the notes they should follow. */
export function scorePianoKeys(input: PianoKeysMetricsInput): PianoKeysMetrics {
  const tolerance = input.toleranceSec ?? 0.06;
  const from = input.from ?? Number.NEGATIVE_INFINITY;
  const to = input.to ?? Number.POSITIVE_INFINITY;
  const registerOf = new Map(input.stageLightIds.map((id, register) => [id, register] as const));
  const registers = input.stageLightIds.length;
  const notes = input.onsets.filter(o => Number.isFinite(o.time) && o.time >= from && o.time < to).sort((a, b) => a.time - b.time);
  const flashes = input.effects
    .filter(e => e.parameters.visualConcept && e.parameters.pulseFlash && registerOf.has(e.lightId) && e.startTime >= from && e.startTime < to)
    .map(e => ({ time: e.startTime, register: registerOf.get(e.lightId) as number }))
    .sort((a, b) => a.time - b.time || a.register - b.register);

  // one to one, nearest pair first
  const pairs: Array<{ note: number; flash: number; distance: number }> = [];
  let low = 0;
  for (let f = 0; f < flashes.length; f++) {
    while (low < notes.length && notes[low].time < flashes[f].time - tolerance) low++;
    for (let n = low; n < notes.length && notes[n].time <= flashes[f].time + tolerance; n++) {
      pairs.push({ note: n, flash: f, distance: Math.abs(notes[n].time - flashes[f].time) });
    }
  }
  pairs.sort((a, b) => a.distance - b.distance || a.note - b.note || a.flash - b.flash);
  const noteFlash = new Map<number, number>();
  const usedFlash = new Set<number>();
  for (const pair of pairs) {
    if (noteFlash.has(pair.note) || usedFlash.has(pair.flash)) continue;
    noteFlash.set(pair.note, pair.flash);
    usedFlash.add(pair.flash);
  }

  const confidentIdx = notes.map((o, i) => (isConfidentPitch(o) ? i : -1)).filter(i => i >= 0);
  const matchedConfident = confidentIdx.filter(i => noteFlash.has(i));
  const rho = spearman(
    matchedConfident.map(i => Math.log2(notes[i].pitchHz as number)),
    matchedConfident.map(i => flashes[noteFlash.get(i) as number].register)
  );

  const modesGiven = !!input.sections?.some(s => s.mode !== undefined);
  const inTilt = (time: number): boolean => !!input.sections?.some(s => s.mode === 'tilt' && time >= s.startTime && time < s.endTime);
  const pitchedMatched = modesGiven ? matchedConfident.filter(i => !inTilt(notes[i].time)) : matchedConfident;
  const rhoPitched = modesGiven
    ? spearman(pitchedMatched.map(i => Math.log2(notes[i].pitchHz as number)), pitchedMatched.map(i => flashes[noteFlash.get(i) as number].register))
    : rho;

  const spans = input.sections && input.sections.length > 0
    ? input.sections
    : [{ startTime: Number.isFinite(from) ? from : 0, endTime: Number.isFinite(to) ? to : Number.MAX_VALUE, label: 'all' }];
  const sections: PianoKeysSectionCoverage[] = [];
  for (const span of spans) {
    const lo = Math.max(span.startTime, from);
    const hi = Math.min(span.endTime, to);
    const inside = flashes.filter(f => f.time >= lo && f.time < hi);
    if (inside.length === 0) continue;
    const used = new Set(inside.map(f => f.register)).size;
    sections.push({
      label: span.label ?? '',
      startTime: round3(lo),
      endTime: round3(Math.min(hi, 1e9)),
      registers,
      registersUsed: used,
      cues: inside.length,
      share: registers > 0 ? round3(used / registers) : 0
    });
  }
  const target = registers <= PIANO_KEYS_FULL_COVERAGE_MAX_LIGHTS ? PIANO_KEYS_COVERAGE_TARGET : PIANO_KEYS_COVERAGE_TARGET_MANY;
  const mean = sections.length > 0 ? round3(sections.reduce((s, c) => s + c.share, 0) / sections.length) : null;
  const overall = registers > 0 ? round3(new Set(flashes.map(f => f.register)).size / registers) : 0;
  const cuedShare = confidentIdx.length > 0 ? round3(matchedConfident.length / confidentIdx.length) : null;

  const coverageOk = mean !== null && mean >= target - 1e-9;
  const headline = modesGiven ? rhoPitched : rho; // the number compared with the target: without the band-tilt sections when they are known
  const rhoOk = headline !== null && headline >= PIANO_KEYS_RHO_TARGET;
  const pass = rhoOk && coverageOk;
  const parts: string[] = [];
  if (flashes.length === 0) {
    parts.push('No piano-keys flashes in this window, so there is nothing to judge.');
  } else {
    if (headline === null) parts.push('The pitch order cannot be judged (too few notes, or only one pitch or one strip was used).');
    else if (headline >= PIANO_KEYS_RHO_TARGET) parts.push(`Pitch order reads correctly: higher notes light strips further along (rho ${headline.toFixed(2)}, target ${PIANO_KEYS_RHO_TARGET}).`);
    else if (headline >= RHO_WEAK) parts.push(`Pitch order is only partly followed (rho ${headline.toFixed(2)}, target ${PIANO_KEYS_RHO_TARGET}).`);
    else parts.push(`The strips do not follow pitch (rho ${headline.toFixed(2)}, target ${PIANO_KEYS_RHO_TARGET}).`);
    if (mean !== null) {
      parts.push(
        coverageOk
          ? `Every section uses ${target === 1 ? 'all' : 'enough'} of its ${registers} strips (${pct(mean)} on average).`
          : `Only ${pct(mean)} of the ${registers} strips play per section on average (target ${pct(target)}): some keys stay dark.`
      );
    }
    if (cuedShare !== null) parts.push(`${pct(cuedShare)} of the confident notes got a flash.`);
  }
  return {
    registers,
    notes: { inWindow: notes.length, confident: confidentIdx.length, matched: noteFlash.size, confidentMatched: matchedConfident.length, flashes: flashes.length },
    rho: rho === null ? null : round3(rho),
    rhoNotes: matchedConfident.length,
    rhoPitched: rhoPitched === null ? null : round3(rhoPitched),
    rhoPitchedNotes: pitchedMatched.length,
    rhoHeadline: headline === null ? null : round3(headline),
    pitchedSections: modesGiven ? sections.filter(s => (input.sections ?? []).some(x => x.mode === 'pitch' && x.startTime <= s.startTime + 1e-6 && x.endTime >= s.endTime - 1e-6)).length : 0,
    tiltSections: modesGiven ? sections.filter(s => (input.sections ?? []).some(x => x.mode === 'tilt' && x.startTime <= s.startTime + 1e-6 && x.endTime >= s.endTime - 1e-6)).length : 0,
    coverage: { sections, mean, overall, target },
    cuedShare,
    rhoTarget: PIANO_KEYS_RHO_TARGET,
    pass,
    verdict: parts.join(' ')
  };
}
