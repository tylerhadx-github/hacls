/**
 * Visual concept `piano_keys` (ADR-010): the pure core, called by `applyVisualConcepts` (`visualConceptPass`). The fast local strips play like a keyboard: a note's
 * pitch register picks the strip (low notes on the left strip, high notes on the right strip), the note flashes that strip in the
 * section's palette colour, and the strip falls back to a dim rest so the next key reads.
 *
 * Pure and deterministic: no Vue, no stores, no clock, no `Math.random`, no mutation of the input. It does not plan a show
 * itself and knows nothing of `planShow`, `pulseLock` or the exporter; the pass integrates it. It returns the cues the concept would
 * add, plus a report. The caller removes its own plain-colour cues on `result.claimed` spans and inserts `result.effects`.
 *
 * Reserved windows: `input.reserved` lists spans per light the planner keeps (opening white accents, peak dark rests, post-peak
 * drops, scene cues of sections the concept does not play). The playable part of a section is the section minus those windows
 * (pieces of at least `MIN_PIECE`): a note that falls in a window is dropped as `reserved`, a flash never starts in one and a
 * decay never runs into one.
 *
 * Role binding (never by name or entity id), `pianoKeysRoles`:
 *  - `fast_stage`: in show, local LAN, fast latency class (`getLatencyClass`, measured Govee LAN strips), not a plug/switch,
 *    not a white-only strip (it cannot show the section colour), not a per-segment cloud entity. Ordered by
 *    `classifyLights().order` (the 3D / 2D placement x) then id; `direction: 'rtl'` reverses. Register 0 is the lowest.
 *  - slow local lights (LIFX, ~360 ms awaited call) get no per-note cue. With `slowAccent: true` they get one steady
 *    section-colour cue per section (at least `SLOW_LIGHT_MIN_PULSE_SPACING` long), default off.
 *  - cloud_iot lamps, cloud strip entities, plugs, relays and lights not in the show are never driven.
 *  Fewer than 2 fast lights: `status: 'insufficient_rig'`, a reason, and NO effects.
 *
 * Register (which strip), per section, local to the section so every strip is used whatever the song key is:
 *  - pitch mode: onsets with `pitchHz > 0` and `pitchConfidence >= PIANO_KEYS_MIN_CONFIDENCE` (unknown confidence counts as
 *    `PIANO_KEYS_UNKNOWN_CONFIDENCE`). Their log2 pitch is grouped into clusters of identical pitch (gaps under
 *    `PIANO_KEYS_CLUSTER_SEMITONES`, 0.05 st), and the clusters are cut into N (= number of fast lights) quantile bins by the share of
 *    notes they hold. With fewer clusters than strips the biggest cluster is cut in two by rank until every strip has one (only where its
 *    neighbouring pitches differ); with as many or more clusters than strips, every strip gets at least one cluster (`binByQuantile`).
 *    Only the confident notes get a cue.
 *  - spectral-tilt fallback (`fallback: true`) when fewer than `PIANO_KEYS_MIN_CONFIDENT_SHARE` of the section's onsets are
 *    confident, or the confident pitches are flat (spread under `PIANO_KEYS_MIN_PITCH_SPREAD_SEMITONES`): the same quantile
 *    binning on the band tilt `(mid + 2 * high) / (bass + mid + high)` (bass-heavy notes low, high-heavy notes high). Without
 *    band strengths too, the section is skipped (`status: 'skipped'`).
 *
 * Cues per note, in order: a short flash on the register's strip (`transition: 0`, brightness from the note's strength, 35 to
 * 100 %, relative to the section's 90th percentile strength), then a decay cue back to the tier's rest brightness
 * (`PULSE_REST_BRIGHTNESS`) with `transition = sustainSec` (default 0.15 s), which holds until the strip's next note or the
 * section's modifiable end. A strip that plays in a section also gets a rest cue from the section start to its first note.
 * The cues of one light never overlap. Every cue carries `parameters.visualConcept = true`; flashes also `pulseFlash`.
 * The modifiable end of a section is the choreographer's rule: a section before a peak stops one bar (at least 2 s) early.
 *
 * Limits (constants reused from `pulseExtractor`, `transportLimiter`-adjacent `showSyncScore` and `pulseLock`, not copied):
 *  - per light: notes at least `limits.minGapSec` apart (`PULSE_DEFAULTS.minGap`), at most `maxNotesPerSecPerLight` in any 1 s
 *    window (`PULSE_DEFAULTS.maxRate`, and the LAN ceiling at 2 calls per note);
 *  - whole stage: at most `maxNotesPerSecTotal[tier]` notes in any 1 s window (4 calm and groove, 6 peak, ADR-010 table);
 *  - calm sections run at half rate like Pulse Lock (`calmHalfRate`): both caps are halved there;
 *  - a call budget (`callCeiling`, calls this pass may add; `pianoKeysCallBudget` derives it from `pulseCallCeiling`).
 *  Thinning keeps the strongest note first (ties: earlier). The budget drops the weakest kept notes first. The report counts
 *  what was dropped, per section and per reason.
 */
import type { Effect, Light } from '../types/models';
import { EffectType, LightType, TRANSPORT_MIN_CUE_SPACING, getLatencyClass, getTransportType } from '../types/models';
import { isInShow } from './lightsInShow';
import { classifyLights } from './lightRoles';
import { PULSE_DEFAULTS } from './pulseExtractor';
import { PULSE_FLASH_BRIGHTNESS, PULSE_REST_BRIGHTNESS, SLOW_LIGHT_MIN_PULSE_SPACING, pulseCallCeiling, type PulseTier } from './pulseLock';
import type { LockedDensity } from './sceneChoreographer';
import { TRANSPORT_CALL_CEILING } from './showSyncScore';
import type { ShowSection } from './songStructure';

// ---------------------------------------------------------------------------------------------------------------
// constants

/** Pitch counts only at this confidence or higher (Slice 0 GO condition, ADR-010 "Pitch audit"). */
export const PIANO_KEYS_MIN_CONFIDENCE = 0.35;
/** An onset without `pitchConfidence` (an older analysis) counts as this confident. */
export const PIANO_KEYS_UNKNOWN_CONFIDENCE = 0.5;
/** Below this share of confident onsets a section uses the spectral-tilt fallback (Slice 0 GO condition). */
export const PIANO_KEYS_MIN_CONFIDENT_SHARE = 0.6;
/** Confident pitches whose 10th to 90th percentile spread is under this many semitones are flat: no registers to bin. */
export const PIANO_KEYS_MIN_PITCH_SPREAD_SEMITONES = 2;
/**
 * Pitches closer than this (semitones) are the same pitch and never split between strips. Deliberately tiny: the estimator's median
 * error is 0.15 st and p90 0.7 st (ADR-010), so a wider rule merges neighbouring notes (on Carol it merged A4 and A#4 and left a strip
 * dark). Neighbouring notes are separated by rank instead (binByQuantile cuts the biggest cluster when strips outnumber clusters).
 */
export const PIANO_KEYS_CLUSTER_SEMITONES = 0.05;
/** Weakest note flash, % (a louder tier raises it so the flash always rises above the rest level). */
export const PIANO_KEYS_BRIGHTNESS_MIN = 35;
export const PIANO_KEYS_BRIGHTNESS_MAX = PULSE_FLASH_BRIGHTNESS;
/** Decay from a flash to the rest level, seconds (ADR-010 `sustainSec` default). */
export const PIANO_KEYS_SUSTAIN_SEC = 0.15;
/** Whole-stage notes per second in a peak section (ADR-010 table: 4 in calm and groove, 6 at peaks). */
export const PIANO_KEYS_PEAK_RATE = 6;
/** Fewest notes a section needs to be given registers (the same evidence floor as Pulse Lock's extractor). */
export const PIANO_KEYS_MIN_NOTES = PULSE_DEFAULTS.minOnsets;
/** Calm sections run at this share of the rate (Pulse Lock plays every second pulse there). */
export const PIANO_KEYS_CALM_RATE_DIVISOR = 2;

/** A note is a flash call plus a decay call. */
const CALLS_PER_NOTE = 2;
/** The flash holds at most this long, and at most half the gap to the strip's next note. */
const HOLD_SEC = 0.12;
/** A flash must rise at least this much above the rest level (the sync score's default brightness step). */
const MIN_RISE = 10;
/** Cue pieces shorter than this are not worth a call (Pulse Lock's pieces). */
const MIN_PIECE = 0.05;
const MIN_TAIL = 0.03;
/** Notes closer than this to the end of the modifiable range are skipped (Pulse Lock's END_MARGIN). */
const END_MARGIN = 0.15;
/** The choreographer's build-up ramp before a peak: one bar, at least this many seconds (Pulse Lock's RAMP_MIN_SECONDS). */
const RAMP_MIN_SECONDS = 2;
const STRENGTH_PERCENTILE = 0.9;
const EPS = 1e-6;

const round3 = (value: number): number => Math.round(value * 1000) / 1000;
const clamp = (value: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, value));

export interface PianoKeysLimits {
  /** Shortest time between two notes on one light, seconds. */
  minGapSec: number;
  /** Most notes one light plays in any 1 s window. */
  maxNotesPerSecPerLight: number;
  /** Most notes the whole stage plays in any 1 s window, by the tier of the note's section. */
  maxNotesPerSecTotal: Record<PulseTier, number>;
}

export const DEFAULT_PIANO_KEYS_LIMITS: PianoKeysLimits = {
  minGapSec: Math.max(TRANSPORT_MIN_CUE_SPACING.local_lan, PULSE_DEFAULTS.minGap),
  maxNotesPerSecPerLight: Math.min(
    PULSE_DEFAULTS.maxRate,
    Math.floor(TRANSPORT_CALL_CEILING.local_lan.calls / TRANSPORT_CALL_CEILING.local_lan.windowSec / CALLS_PER_NOTE)
  ),
  maxNotesPerSecTotal: { calm: PULSE_DEFAULTS.maxRate, groove: PULSE_DEFAULTS.maxRate, peak: PIANO_KEYS_PEAK_RATE }
};

/**
 * Calls this pass may add on top of a show that already costs `baseCalls`: the shared Pulse Lock ceiling for the song
 * (`pulseCallCeiling`) minus what is there. Never negative.
 */
export const pianoKeysCallBudget = (duration: number, baseCalls: number, density: LockedDensity = 'sparse', highCeiling = false): number =>
  Math.max(0, pulseCallCeiling(duration, density, highCeiling) - Math.max(0, baseCalls));

// ---------------------------------------------------------------------------------------------------------------
// types

export type PianoKeysRgb = { r: number; g: number; b: number };

export interface PianoKeysSection extends Pick<ShowSection, 'startTime' | 'endTime'> {
  groupId?: number;
  label?: string;
  /** Energy tier of the section (`pulseSectionTiers`). */
  tier: PulseTier;
}

export interface PianoKeysOnset {
  time: number;
  /** 0-100, relative to the song's loudest onset. */
  strength?: number;
  pitchHz?: number;
  /** 0-1 (absent in older analyses). */
  pitchConfidence?: number;
  bassStrength?: number;
  midStrength?: number;
  highStrength?: number;
}

export interface PianoKeysInput {
  sections: readonly PianoKeysSection[];
  onsets: readonly PianoKeysOnset[];
  /** The lights the planner works with. Only in-show, fast, local colour lights ever get a cue. */
  lights: readonly Light[];
  /** The whole rig (placement of a light depends on the others, as in the 3D view). Default: `lights`. */
  allLights?: readonly Light[];
  /** The palette colour of each section group, keyed by `groupId` (a section without one: `-(index + 1)`). */
  sectionColors: ReadonlyMap<number, PianoKeysRgb>;
  /** Colour of a section whose group has no entry (reported as a warning). */
  fallbackColor: PianoKeysRgb;
  duration: number;
  bpm: number;
  /** Most calls (cues) this pass may add (`pianoKeysCallBudget`). */
  callCeiling: number;
  limits?: Partial<PianoKeysLimits>;
  /** `ltr` (default): the lowest register is the left-most strip. */
  direction?: 'ltr' | 'rtl';
  /** Decay from a flash to the rest level, seconds. */
  sustainSec?: number;
  /** Calm sections run at half rate (default true, like Pulse Lock). */
  calmHalfRate?: boolean;
  /** Give slow local lights (LIFX) one steady section-colour cue per section. Default false: they get nothing. */
  slowAccent?: boolean;
  /**
   * A fast light with no note in a played section holds the section colour at the rest level for the whole section (and is claimed), so no
   * other pass (Pulse Lock) drives it there and every key is visible. Default false (the core alone adds cues only where notes play).
   */
  restIdleStrips?: boolean;
  /**
   * Windows of a stage light that the concept must leave to the planner's own cue (ADR-010 section 1.3: an opening peak white accent, a
   * dark rest or post-peak drop, a neighbouring section's scene). They are carved out of the playable span of that light: no cue is
   * written there, no claim covers it, and a note that falls in one is dropped as `reserved`.
   */
  reserved?: readonly PianoKeysReservedWindow[];
  /** Makes unique ids for the cues created here. Called in a fixed order after the cues are sorted. */
  newId: () => string;
}

export interface PianoKeysReservedWindow {
  lightId: string;
  startTime: number;
  endTime: number;
}

export interface PianoKeysStageLight {
  lightId: string;
  name: string;
  /** Placement order (metres, left to right) the register order comes from. */
  order: number;
  /** 0 = lowest pitch register. */
  register: number;
}

export interface PianoKeysExcludedLight {
  lightId: string;
  name: string;
  reason: string;
}

export interface PianoKeysRoles {
  /** In register order (lowest first). */
  stage: PianoKeysStageLight[];
  slow: Light[];
  excluded: PianoKeysExcludedLight[];
}

export type PianoKeysMode = 'pitch' | 'tilt' | 'none';
export type PianoKeysFallbackReason = '' | 'low_confidence' | 'flat_pitch' | 'too_few_confident';
/** `reserved`: the note falls in a window the planner's own cue keeps verbatim (an opening white accent, a dark rest, a neighbour's scene). */
export type PianoKeysDropReason = 'min_gap' | 'light_rate' | 'total_rate' | 'budget' | 'reserved';

export interface PianoKeysSectionReport {
  /** Index in `input.sections`. */
  index: number;
  startTime: number;
  endTime: number;
  /** End of the range the concept may use (before a pre-peak build-up ramp). */
  limitTime: number;
  label: string;
  tier: PulseTier;
  groupKey: number;
  status: 'played' | 'skipped';
  reason: string;
  mode: PianoKeysMode;
  /** The spectral-tilt fallback is in use. */
  fallback: boolean;
  fallbackReason: PianoKeysFallbackReason;
  /** Onsets in the usable range of the section. */
  onsets: number;
  confident: number;
  /** Confident onsets / onsets, 0-1. */
  confidentShare: number;
  /** Notes that were given a register (before thinning). */
  qualifying: number;
  kept: number;
  /** Qualifying notes that were thinned or budget-dropped. */
  dropped: number;
  droppedBy: Record<PianoKeysDropReason, number>;
  /** Strips (registers) in the stage and how many of them play a note here. */
  registers: number;
  registersUsed: number;
}

export interface PianoKeysNoteCue {
  time: number;
  lightId: string;
  /** 0 = lowest register. */
  register: number;
  sectionIndex: number;
  brightness: number;
  strength: number;
  pitchHz?: number;
  mode: PianoKeysMode;
}

export interface PianoKeysDroppedNote {
  time: number;
  sectionIndex: number;
  strength: number;
  reason: PianoKeysDropReason;
}

export interface PianoKeysClaimedSpan {
  lightId: string;
  sectionIndex: number;
  startTime: number;
  endTime: number;
}

export type PianoKeysStatus = 'ok' | 'insufficient_rig' | 'no_sections' | 'no_onsets' | 'no_playable_sections' | 'no_budget';

export interface PianoKeysReport {
  sections: PianoKeysSectionReport[];
  totals: {
    onsets: number;
    qualifying: number;
    kept: number;
    dropped: number;
    droppedBy: Record<PianoKeysDropReason, number>;
    sectionsPlayed: number;
    sectionsSkipped: number;
    fallbackSections: number;
    /** Cues written (one Home Assistant call each, before any grouping by the exporter). */
    calls: number;
    callCeiling: number;
    /** Most notes any one light plays in any 1 s window, and the most calls per light in any 1 s window. */
    peakNotesPerLightPerSec: number;
    peakCallsPerLightPerSec: number;
    peakNotesTotalPerSec: number;
  };
  warnings: string[];
}

export interface PianoKeysResult {
  ok: boolean;
  status: PianoKeysStatus;
  /** Plain-language reason when `ok` is false (empty otherwise). */
  reason: string;
  effects: Effect[];
  /** The spans of the stage lights the concept now owns: the caller drops its own cues there. */
  claimed: PianoKeysClaimedSpan[];
  stage: PianoKeysStageLight[];
  excluded: PianoKeysExcludedLight[];
  /** The kept notes in time order: which light fired for which note. */
  notes: PianoKeysNoteCue[];
  droppedNotes: PianoKeysDroppedNote[];
  report: PianoKeysReport;
}

// ---------------------------------------------------------------------------------------------------------------
// role binding

const SEGMENT_ENTITY = /_segment_\d+$/i;

/** Which lights are the keyboard, which are slow, and why each other light is left alone. Pure. */
export function pianoKeysRoles(lights: readonly Light[], allLights?: readonly Light[], direction: 'ltr' | 'rtl' = 'ltr'): PianoKeysRoles {
  const excluded: PianoKeysExcludedLight[] = [];
  const slow: Light[] = [];
  const fast: Light[] = [];
  const skip = (light: Light, reason: string) => excluded.push({ lightId: light.id, name: light.name, reason });
  for (const light of lights) {
    const transport = getTransportType(light);
    if (!isInShow(light)) skip(light, 'Not in show: switched off in Step 2, so the show never touches it.');
    else if (SEGMENT_ENTITY.test(light.entityId ?? '')) skip(light, 'Per-segment strip entity: cloud-routed (2 cloud calls per segment), never in the show path.');
    else if (light.type === LightType.GeenioSocket) skip(light, 'Smart plug or switch: on/off only, never a key.');
    else if (transport === 'relay_switch') skip(light, 'Relay switch: on/off only, at least 0.5 s apart, never a key.');
    else if (transport === 'cloud_iot') skip(light, 'Cloud-only lamp (cloud_iot): commands must stay 2 s apart, never a key.');
    else if (getLatencyClass(light) !== 'fast') {
      skip(light, 'Slow light (about 360 ms per call): no per-note cues.');
      slow.push(light);
    } else if (light.type === LightType.GoveeStripWhite) skip(light, 'White-only strip: it cannot show the section colour.');
    else fast.push(light);
  }
  const rig = [...(allLights ?? lights)];
  const orderById = new Map(classifyLights(rig).map(role => [role.light.id, role.order] as const));
  const ordered = fast
    .map((light, index) => ({ light, order: orderById.get(light.id) ?? index }))
    .sort((a, b) => a.order - b.order || (a.light.id < b.light.id ? -1 : a.light.id > b.light.id ? 1 : 0));
  if (direction === 'rtl') ordered.reverse();
  const stage = ordered.map((entry, register) => ({ lightId: entry.light.id, name: entry.light.name, order: entry.order, register }));
  return { stage, slow, excluded };
}

// ---------------------------------------------------------------------------------------------------------------
// register binning

/**
 * Cut `values` into `bins` quantile bins and return each value's bin (0..bins-1), aligned with the input. Values closer than
 * `clusterGap` (single-link, after sorting) are one cluster and always share a bin; a cluster's bin is that of the middle of
 * the share of values it holds, so every bin is as full as the clusters allow. Pure, deterministic.
 */
export function binByQuantile(values: readonly number[], bins: number, clusterGap: number): number[] {
  const count = Number.isFinite(bins) ? Math.floor(bins) : 0;
  const out = new Array<number>(values.length).fill(0);
  if (values.length === 0 || count <= 1) return out;
  // a non-finite value has no register: it shares bin 0 and takes no part in the cut
  const order = values
    .map((value, index) => ({ value, index }))
    .filter(entry => Number.isFinite(entry.value))
    .sort((a, b) => a.value - b.value || a.index - b.index);
  const n = order.length;
  if (n === 0) return out;
  const gap = Number.isFinite(clusterGap) ? clusterGap : 0;
  // single-link clusters as [from, to) ranges into `order`
  let clusters: Array<[number, number]> = [];
  let i = 0;
  while (i < n) {
    let j = i + 1;
    while (j < n && order[j].value - order[j - 1].value < gap - 1e-12) j++;
    clusters.push([i, j]);
    i = j;
  }
  // The cut of a cluster nearest its middle that does not separate equal values; -1 when every adjacent step is equal (nothing to cut).
  const cutOf = (from: number, to: number): number => {
    const half = (from + to) / 2;
    let cut = -1;
    for (let k = from + 1; k < to; k++) {
      if (order[k].value - order[k - 1].value <= 1e-12) continue;
      if (cut < 0 || Math.abs(k - half) < Math.abs(cut - half)) cut = k;
    }
    return cut;
  };
  // Fewer clusters than bins would leave a bin (a strip) dark: cut the biggest cluster that can be cut in two by rank, at the
  // cut nearest its middle that does not separate equal values, until every bin has a cluster (or nothing can be cut).
  while (clusters.length < count) {
    const candidates = clusters
      .map((range, position) => ({ range, position, cut: cutOf(range[0], range[1]) }))
      .filter(candidate => candidate.cut >= 0)
      .sort((a, b) => b.range[1] - b.range[0] - (a.range[1] - a.range[0]) || a.position - b.position);
    if (candidates.length === 0) break;
    const { range: [from, to], position, cut } = candidates[0];
    clusters = [...clusters.slice(0, position), [from, cut], [cut, to], ...clusters.slice(position + 1)];
  }
  const total = clusters.length;
  let previous = -1;
  clusters.forEach(([from, to], position) => {
    let bin = clamp(Math.floor(((from + to) / 2 / n) * count), 0, count - 1);
    if (total >= count) {
      // every bin gets at least one cluster, however skewed the counts: a cluster moves at most one bin on from the last one,
      // and leaves enough clusters behind for the bins still to come (with as many clusters as bins this is the position)
      bin = clamp(bin, Math.max(previous, count - (total - position)), previous + 1);
    }
    previous = bin;
    for (let k = from; k < to; k++) out[order[k].index] = bin;
  });
  return out;
}

const percentile = (sorted: readonly number[], q: number): number => (sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.ceil(q * (sorted.length - 1) - 1e-9))]);

/** How a section's onsets decide between pitch registers and the band-tilt fallback (one rule for the planner and the sync panel). */
export interface PitchSectionStatus {
  count: number;
  confident: number;
  /** Confident onsets / onsets, 0-1. */
  share: number;
  /** 10th to 90th percentile spread of the confident pitches, semitones. */
  spread: number;
  confidentEnough: boolean;
  flat: boolean;
  /** Enough of the onsets are confident and the pitch is not flat, but fewer than PIANO_KEYS_MIN_NOTES are confident. */
  tooFew: boolean;
  /** The section plays pitch registers (not the band tilt). */
  pitched: boolean;
}

export function pitchSectionStatus(notes: ReadonlyArray<{ confident: boolean; pitchHz?: number }>): PitchSectionStatus {
  const confidentNotes = notes.filter(n => n.confident && typeof n.pitchHz === 'number' && n.pitchHz > 0);
  const logs = confidentNotes.map(n => Math.log2(n.pitchHz as number)).sort((a, b) => a - b);
  const spread = logs.length > 0 ? 12 * (percentile(logs, 0.9) - percentile(logs, 0.1)) : 0;
  const share = notes.length > 0 ? confidentNotes.length / notes.length : 0;
  const confidentEnough = notes.length > 0 && share >= PIANO_KEYS_MIN_CONFIDENT_SHARE;
  const flat = spread < PIANO_KEYS_MIN_PITCH_SPREAD_SEMITONES;
  const tooFew = confidentEnough && !flat && confidentNotes.length < PIANO_KEYS_MIN_NOTES;
  return { count: notes.length, confident: confidentNotes.length, share, spread, confidentEnough, flat, tooFew, pitched: confidentEnough && !flat && !tooFew };
}

/** True when a pitch estimate with this confidence may drive a key. */
export const isConfidentPitch = (onset: Pick<PianoKeysOnset, 'pitchHz' | 'pitchConfidence'>): boolean => {
  if (!(typeof onset.pitchHz === 'number' && Number.isFinite(onset.pitchHz) && onset.pitchHz > 0)) return false;
  const confidence = typeof onset.pitchConfidence === 'number' && Number.isFinite(onset.pitchConfidence) ? onset.pitchConfidence : PIANO_KEYS_UNKNOWN_CONFIDENCE;
  return confidence >= PIANO_KEYS_MIN_CONFIDENCE;
};

/** Band tilt of an onset, 0 (all bass) to 2 (all high); undefined without all three band strengths. */
export function bandTilt(onset: Pick<PianoKeysOnset, 'bassStrength' | 'midStrength' | 'highStrength'>): number | undefined {
  const { bassStrength: bass, midStrength: mid, highStrength: high } = onset;
  if (![bass, mid, high].every(v => typeof v === 'number' && Number.isFinite(v))) return undefined;
  const sum = Math.max(0, bass as number) + Math.max(0, mid as number) + Math.max(0, high as number);
  return sum <= 0 ? 1 : (Math.max(0, mid as number) + 2 * Math.max(0, high as number)) / sum;
}

// ---------------------------------------------------------------------------------------------------------------
// the plan

interface Note {
  time: number;
  strength: number;
  pitchHz?: number;
  confident: boolean;
  tilt?: number;
}

interface Candidate {
  /** Position in the candidate list (stable tie-break). */
  id: number;
  time: number;
  strength: number;
  sectionPos: number;
  register: number;
  lightId: string;
  pitchHz?: number;
  mode: PianoKeysMode;
  /** Index of the playable piece of the light's span in the section this note sits in (see `SectionPlan.pieces`). */
  piece: number;
}

/** The part of a light's section span the concept may play: the span minus the reserved windows. */
interface Piece {
  start: number;
  end: number;
}

interface SectionPlan {
  index: number;
  start: number;
  end: number;
  limit: number;
  tier: PulseTier;
  groupKey: number;
  label: string;
  color: PianoKeysRgb;
  report: PianoKeysSectionReport;
  /** Spread of the section's strengths used as 100 % (the 90th percentile of the qualifying notes). */
  strengthRef: number;
  /** Per stage light: the playable pieces of `[start, limit]` once the reserved windows are carved out. */
  pieces: Map<string, Piece[]>;
}

/** `[from, to]` minus the windows, keeping pieces long enough to be worth a call. */
function carve(from: number, to: number, windows: ReadonlyArray<readonly [number, number]>): Piece[] {
  let pieces: Piece[] = [{ start: from, end: to }];
  for (const [ws, we] of windows) {
    if (we <= from + EPS || ws >= to - EPS) continue;
    pieces = pieces.flatMap(piece => {
      if (we <= piece.start + EPS || ws >= piece.end - EPS) return [piece];
      const parts: Piece[] = [];
      if (ws > piece.start + EPS) parts.push({ start: piece.start, end: ws });
      if (we < piece.end - EPS) parts.push({ start: we, end: piece.end });
      return parts;
    });
  }
  return pieces.filter(piece => piece.end - piece.start >= MIN_PIECE);
}

const emptyDropped = (): Record<PianoKeysDropReason, number> => ({ min_gap: 0, light_rate: 0, total_rate: 0, budget: 0, reserved: 0 });

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Insert `time` into the ascending list and return its position. */
function insertSorted(list: number[], time: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid] <= time) lo = mid + 1;
    else hi = mid;
  }
  list.splice(lo, 0, time);
  return lo;
}

/** True when `times` (ascending, the candidate already inserted at `pos`) holds more than `cap` notes in some 1 s window through `pos`. */
function windowViolates(times: readonly number[], pos: number, cap: number): boolean {
  for (let k = Math.max(0, pos - cap); k <= pos; k++) {
    const last = k + cap;
    if (last >= times.length) break;
    if (times[last] - times[k] < 1 - EPS) return true;
  }
  return false;
}

/** The most notes inside any 1 s window of an ascending time list. */
function peakPerSecond(times: readonly number[]): number {
  let most = 0;
  let from = 0;
  for (let i = 0; i < times.length; i++) {
    while (times[i] - times[from] >= 1 - EPS) from++;
    most = Math.max(most, i - from + 1);
  }
  return most;
}

/** Why a rig with `fastLights` playable lights cannot play keys (empty when it can). */
export const pianoKeysRigReason = (fastLights: number): string =>
  fastLights >= 2
    ? ''
    : `Piano keys needs at least 2 fast local lights in the show (found ${fastLights}): it maps pitch registers across strips. ` +
      'Cloud lamps, plugs, slow lights and lights not in the show cannot play keys.';

const insufficient = (status: PianoKeysStatus, reason: string, roles: PianoKeysRoles, input: PianoKeysInput): PianoKeysResult => ({
  ok: false,
  status,
  reason,
  effects: [],
  claimed: [],
  stage: roles.stage,
  excluded: roles.excluded,
  notes: [],
  droppedNotes: [],
  report: {
    sections: [],
    totals: {
      onsets: input.onsets.length,
      qualifying: 0,
      kept: 0,
      dropped: 0,
      droppedBy: emptyDropped(),
      sectionsPlayed: 0,
      sectionsSkipped: 0,
      fallbackSections: 0,
      calls: 0,
      callCeiling: input.callCeiling,
      peakNotesPerLightPerSec: 0,
      peakCallsPerLightPerSec: 0,
      peakNotesTotalPerSec: 0
    },
    warnings: []
  }
});

/**
 * Plan the `piano_keys` concept. Pure and deterministic; the output depends only on the input values (the onset order does
 * not matter). See the file comment for the rules.
 */
export function planPianoKeys(input: PianoKeysInput): PianoKeysResult {
  const limits: PianoKeysLimits = {
    ...DEFAULT_PIANO_KEYS_LIMITS,
    ...input.limits,
    maxNotesPerSecTotal: { ...DEFAULT_PIANO_KEYS_LIMITS.maxNotesPerSecTotal, ...input.limits?.maxNotesPerSecTotal }
  };
  const sustain = clamp(input.sustainSec ?? PIANO_KEYS_SUSTAIN_SEC, 0, 1.5);
  const calmDivisor = input.calmHalfRate === false ? 1 : PIANO_KEYS_CALM_RATE_DIVISOR;
  const roles = pianoKeysRoles(input.lights, input.allLights, input.direction ?? 'ltr');
  if (roles.stage.length < 2) return insufficient('insufficient_rig', pianoKeysRigReason(roles.stage.length), roles, input);
  if (input.sections.length === 0) return insufficient('no_sections', 'The song has no sections to play keys in.', roles, input);
  const onsets = input.onsets.filter(o => o && Number.isFinite(o.time) && o.time >= 0);
  if (onsets.length === 0) return insufficient('no_onsets', 'This analysis has no onsets, so there are no notes to play. Analyze the song again.', roles, input);

  const warnings: string[] = [];
  const registers = roles.stage.length;
  const beatLen = 60 / (input.bpm > 0 ? input.bpm : 120);
  const rampSeconds = Math.max(4 * beatLen, RAMP_MIN_SECONDS);
  const duration = input.duration > 0 ? input.duration : Number.POSITIVE_INFINITY;

  // reserved windows per stage light, sorted (only finite, positive-length windows count)
  const reservedBy = new Map<string, Array<[number, number]>>();
  for (const window of input.reserved ?? []) {
    if (!window || !Number.isFinite(window.startTime) || !Number.isFinite(window.endTime) || window.endTime <= window.startTime) continue;
    const list = reservedBy.get(window.lightId);
    if (list) list.push([window.startTime, window.endTime]);
    else reservedBy.set(window.lightId, [[window.startTime, window.endTime]]);
  }
  for (const list of reservedBy.values()) list.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  // sections in time order (the report keeps the input index)
  const timeOrder = input.sections
    .map((section, index) => ({ section, index }))
    .sort((a, b) => a.section.startTime - b.section.startTime || a.index - b.index);
  const plans: SectionPlan[] = timeOrder.map(({ section, index }, pos) => {
    const next = timeOrder[pos + 1]?.section;
    const start = section.startTime;
    const end = Math.min(section.endTime, duration);
    const limit = next && next.tier === 'peak' && section.tier !== 'peak' ? Math.max(start, end - rampSeconds) : end;
    const groupKey = section.groupId ?? -(index + 1);
    const color = input.sectionColors.get(groupKey);
    if (!color) warnings.push(`Section ${index + 1} has no palette colour for group ${groupKey}: the fallback colour is used.`);
    const label = section.label || `Section ${index + 1}`;
    const report: PianoKeysSectionReport = {
      index,
      startTime: round3(start),
      endTime: round3(end),
      limitTime: round3(limit),
      label,
      tier: section.tier,
      groupKey,
      status: 'skipped',
      reason: '',
      mode: 'none',
      fallback: false,
      fallbackReason: '',
      onsets: 0,
      confident: 0,
      confidentShare: 0,
      qualifying: 0,
      kept: 0,
      dropped: 0,
      droppedBy: emptyDropped(),
      registers,
      registersUsed: 0
    };
    const pieces = new Map<string, Piece[]>(roles.stage.map(stage => [stage.lightId, carve(start, limit, reservedBy.get(stage.lightId) ?? [])] as const));
    return { index, start, end, limit, tier: section.tier, groupKey, label, color: color ?? input.fallbackColor, report, strengthRef: 1, pieces };
  });

  // onsets, cleaned first (a NaN or Infinity in any number would poison a sort or a comparison) and sorted so the input order never
  // matters: ties go to the louder, the lower pitch, the surer pitch, the band strengths, and last to the input position
  const finiteOr = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
  const sortedOnsets = onsets
    .map((onset, index) => ({
      index,
      time: onset.time,
      strength: finiteOr(onset.strength),
      pitchHz: finiteOr(onset.pitchHz) !== undefined && (onset.pitchHz as number) > 0 ? onset.pitchHz : undefined,
      pitchConfidence: finiteOr(onset.pitchConfidence),
      bassStrength: finiteOr(onset.bassStrength),
      midStrength: finiteOr(onset.midStrength),
      highStrength: finiteOr(onset.highStrength)
    }))
    .sort(
      (a, b) =>
        a.time - b.time ||
        (b.strength ?? 50) - (a.strength ?? 50) ||
        (a.pitchHz ?? 0) - (b.pitchHz ?? 0) ||
        (b.pitchConfidence ?? -1) - (a.pitchConfidence ?? -1) ||
        (b.bassStrength ?? 0) - (a.bassStrength ?? 0) ||
        (b.midStrength ?? 0) - (a.midStrength ?? 0) ||
        (b.highStrength ?? 0) - (a.highStrength ?? 0) ||
        a.index - b.index
    );
  const bySection: Note[][] = plans.map(() => []);
  let cursor = 0;
  for (const onset of sortedOnsets) {
    while (cursor < plans.length && onset.time >= plans[cursor].end - EPS) cursor++;
    if (cursor >= plans.length) break;
    const plan = plans[cursor];
    if (onset.time < plan.start - EPS || onset.time >= plan.limit - END_MARGIN) continue;
    const strength = typeof onset.strength === 'number' && Number.isFinite(onset.strength) ? Math.max(0, onset.strength) : 50;
    bySection[cursor].push({
      time: onset.time,
      strength,
      pitchHz: typeof onset.pitchHz === 'number' && onset.pitchHz > 0 ? onset.pitchHz : undefined,
      confident: isConfidentPitch(onset),
      tilt: bandTilt(onset)
    });
  }

  // registers per section
  const candidates: Candidate[] = [];
  const reservedNotes: Candidate[] = [];
  plans.forEach((plan, sectionPos) => {
    const notes = bySection[sectionPos];
    const row = plan.report;
    row.onsets = notes.length;
    const confidentNotes = notes.filter(n => n.confident);
    row.confident = confidentNotes.length;
    row.confidentShare = notes.length > 0 ? round3(confidentNotes.length / notes.length) : 0;
    if (notes.length < PIANO_KEYS_MIN_NOTES) {
      row.reason = `Only ${notes.length} onset${notes.length === 1 ? '' : 's'} here (at least ${PIANO_KEYS_MIN_NOTES} needed), so no keys are played.`;
      return;
    }
    const { spread, confidentEnough, tooFew, pitched } = pitchSectionStatus(notes);
    let mode: PianoKeysMode;
    let qualifying: Note[];
    if (pitched) {
      mode = 'pitch';
      qualifying = confidentNotes;
    } else {
      const tiltNotes = notes.filter(n => n.tilt !== undefined);
      row.fallbackReason = tooFew ? 'too_few_confident' : confidentEnough ? 'flat_pitch' : 'low_confidence';
      if (tiltNotes.length < PIANO_KEYS_MIN_NOTES) {
        row.reason =
          `Pitch is not reliable here (${Math.round(row.confidentShare * 100)}% of onsets confident` +
          `${tooFew ? `, only ${confidentNotes.length} confident pitches, at least ${PIANO_KEYS_MIN_NOTES} needed` : confidentEnough ? ', pitch range flat' : ''}) and there are no band strengths to fall back on, so no keys are played.`;
        row.fallbackReason = '';
        return;
      }
      mode = 'tilt';
      row.fallback = true;
      qualifying = tiltNotes;
      warnings.push(
        `${plan.label} ${plan.start.toFixed(1)}-${plan.end.toFixed(1)} s: ` +
          (tooFew
            ? `only ${confidentNotes.length} confident pitches here (at least ${PIANO_KEYS_MIN_NOTES} needed), registers follow the band tilt instead.`
            : confidentEnough
            ? `confident pitches are flat (${spread.toFixed(1)} st spread), registers follow the band tilt instead.`
            : `only ${Math.round(row.confidentShare * 100)}% of onsets have a confident pitch (need ${Math.round(PIANO_KEYS_MIN_CONFIDENT_SHARE * 100)}%), registers follow the band tilt instead.`)
      );
    }
    row.mode = mode;
    row.status = 'played';
    row.qualifying = qualifying.length;
    const values = mode === 'pitch' ? qualifying.map(n => Math.log2(n.pitchHz as number)) : qualifying.map(n => n.tilt as number);
    const gap = mode === 'pitch' ? PIANO_KEYS_CLUSTER_SEMITONES / 12 : 1e-9;
    const bins = binByQuantile(values, registers, gap);
    const strengths = qualifying.map(n => n.strength).sort((a, b) => a - b);
    plan.strengthRef = Math.max(percentile(strengths, STRENGTH_PERCENTILE), 1e-6);
    qualifying.forEach((note, k) => {
      const lightId = roles.stage[bins[k]].lightId;
      const piece = (plan.pieces.get(lightId) ?? []).findIndex(p => note.time >= p.start - EPS && note.time < p.end - END_MARGIN);
      const candidate: Candidate = {
        id: candidates.length + reservedNotes.length,
        time: note.time,
        strength: note.strength,
        sectionPos,
        register: bins[k],
        lightId,
        pitchHz: note.pitchHz,
        mode,
        piece
      };
      // a note in a window the planner's own cue keeps (or too close to its end) is not played
      if (piece < 0) reservedNotes.push(candidate);
      else candidates.push(candidate);
    });
  });

  // thinning: the strongest note first, then the weakest kept notes go when the call budget is short
  const droppedNotes: PianoKeysDroppedNote[] = [];
  const drop = (c: Candidate, reason: PianoKeysDropReason) => {
    droppedNotes.push({ time: c.time, sectionIndex: plans[c.sectionPos].index, strength: c.strength, reason });
    const row = plans[c.sectionPos].report;
    row.dropped++;
    row.droppedBy[reason]++;
  };
  for (const c of reservedNotes) drop(c, 'reserved');
  const acceptedAll: number[] = [];
  const acceptedByLight = new Map<string, number[]>(roles.stage.map(s => [s.lightId, []] as const));
  let kept: Candidate[] = [];
  for (const c of [...candidates].sort((a, b) => b.strength - a.strength || a.time - b.time || a.id - b.id)) {
    const tier = plans[c.sectionPos].tier;
    const slowed = (cap: number) => (tier === 'calm' ? Math.max(1, Math.floor(cap / calmDivisor)) : cap);
    const mine = acceptedByLight.get(c.lightId) as number[];
    const at = insertSorted(mine, c.time);
    const neighbours = [mine[at - 1], mine[at + 1]].filter(t => t !== undefined) as number[];
    if (neighbours.some(t => Math.abs(t - c.time) < limits.minGapSec - EPS)) {
      mine.splice(at, 1);
      drop(c, 'min_gap');
      continue;
    }
    if (windowViolates(mine, at, slowed(limits.maxNotesPerSecPerLight))) {
      mine.splice(at, 1);
      drop(c, 'light_rate');
      continue;
    }
    const total = insertSorted(acceptedAll, c.time);
    if (windowViolates(acceptedAll, total, slowed(limits.maxNotesPerSecTotal[tier]))) {
      acceptedAll.splice(total, 1);
      mine.splice(at, 1);
      drop(c, 'total_rate');
      continue;
    }
    kept.push(c);
  }
  kept.sort((a, b) => a.time - b.time || a.register - b.register || a.id - b.id);

  const slowCues = input.slowAccent
    ? plans.flatMap(plan => (plan.report.status === 'played' ? roles.slow.map(light => ({ plan, light })) : [])).filter(({ plan }) => plan.limit - plan.start >= SLOW_LIGHT_MIN_PULSE_SPACING - EPS)
    : [];

  // build the cues (ids later, after the final sort)
  interface Draft {
    light: string;
    registerIndex: number;
    start: number;
    end: number;
    parameters: Effect['parameters'];
  }
  const registerOf = new Map(roles.stage.map(s => [s.lightId, s.register] as const));
  const restIdle = input.restIdleStrips === true;
  /** Flash brightness: the tier's floor (35 %, or the rest level + 10) up to 100 % at the section's 90th percentile strength. */
  const brightnessOf = (c: Candidate): number => {
    const plan = plans[c.sectionPos];
    const floor = Math.max(PIANO_KEYS_BRIGHTNESS_MIN, PULSE_REST_BRIGHTNESS[plan.tier] + MIN_RISE);
    return Math.round(floor + (PIANO_KEYS_BRIGHTNESS_MAX - floor) * clamp(c.strength / plan.strengthRef, 0, 1));
  };
  const build = (notes: readonly Candidate[], slow: readonly (typeof slowCues)[number][]): Draft[] => {
    const drafts: Draft[] = [];
    // one group per playable piece of a light's span in a section (a reserved window splits a span into pieces)
    const byKey = new Map<string, Candidate[]>();
    for (const c of notes) {
      const key = `${c.sectionPos}|${c.lightId}|${c.piece}`;
      const list = byKey.get(key);
      if (list) list.push(c);
      else byKey.set(key, [c]);
    }
    for (const [, list] of byKey) {
      const plan = plans[list[0].sectionPos];
      const lightId = list[0].lightId;
      const piece = (plan.pieces.get(lightId) as Piece[])[list[0].piece];
      const registerIndex = registerOf.get(lightId) as number;
      const rest = PULSE_REST_BRIGHTNESS[plan.tier];
      const color = plan.color;
      const push = (start: number, end: number, brightness: number, transition: number | undefined, flash: boolean) => {
        const parameters: Effect['parameters'] = { color: { ...color }, brightness, visualConcept: true };
        if (transition !== undefined) parameters.transition = round3(transition);
        if (flash) parameters.pulseFlash = true;
        drafts.push({ light: lightId, registerIndex, start: round3(start), end: round3(end), parameters });
      };
      if (list[0].time - piece.start >= MIN_PIECE) push(piece.start, list[0].time, rest, undefined, false);
      list.forEach((c, k) => {
        const nextTime = list[k + 1]?.time ?? piece.end;
        const hold = Math.min(HOLD_SEC, (nextTime - c.time) * 0.5);
        const brightness = brightnessOf(c);
        const decayFrom = c.time + hold;
        if (nextTime - decayFrom >= MIN_TAIL) {
          push(c.time, decayFrom, brightness, 0, true);
          push(decayFrom, nextTime, rest, Math.min(sustain, (nextTime - decayFrom) * 0.5), false);
        } else {
          push(c.time, nextTime, brightness, 0, true);
        }
      });
    }
    if (restIdle) {
      // a piece of a strip with no note in a played section holds the section colour at the rest level, so every key shows and nothing else drives it
      const played = new Set(notes.map(c => c.sectionPos));
      plans.forEach((plan, sectionPos) => {
        if (!played.has(sectionPos)) return;
        for (const stage of roles.stage) {
          (plan.pieces.get(stage.lightId) ?? []).forEach((piece, pieceIndex) => {
            if (byKey.has(`${sectionPos}|${stage.lightId}|${pieceIndex}`)) return;
            drafts.push({
              light: stage.lightId,
              registerIndex: stage.register,
              start: round3(piece.start),
              end: round3(piece.end),
              parameters: { color: { ...plan.color }, brightness: PULSE_REST_BRIGHTNESS[plan.tier], visualConcept: true }
            });
          });
        }
      });
    }
    for (const { plan, light } of slow) {
      drafts.push({
        light: light.id,
        registerIndex: registers + 1,
        start: round3(plan.start),
        end: round3(plan.limit),
        parameters: { color: { ...plan.color }, brightness: PULSE_REST_BRIGHTNESS[plan.tier], visualConcept: true }
      });
    }
    return drafts;
  };

  let usedSlow = slowCues;
  let drafts = build(kept, usedSlow);
  if (drafts.length > input.callCeiling && usedSlow.length > 0) {
    // the notes are the concept: the steady slow-light accents go before any note does
    warnings.push('The call budget has no room for the slow-light accents: they were left out.');
    usedSlow = [];
    drafts = build(kept, usedSlow);
  }
  if (drafts.length > input.callCeiling) {
    // the weakest kept notes first (ties: the later one); a note frees at most 3 calls (flash, decay, an opening rest)
    const weakestFirst = [...kept].sort((a, b) => a.strength - b.strength || b.time - a.time || b.id - a.id);
    const gone = new Set<number>();
    while (drafts.length > input.callCeiling && gone.size < weakestFirst.length) {
      const excess = drafts.length - input.callCeiling;
      const take = Math.max(1, Math.floor(excess / 3));
      for (let k = 0; k < take && gone.size < weakestFirst.length; k++) {
        const victim = weakestFirst[gone.size];
        gone.add(victim.id);
        drop(victim, 'budget');
      }
      kept = kept.filter(c => !gone.has(c.id));
      drafts = build(kept, usedSlow);
    }
  }
  droppedNotes.sort((a, b) => a.time - b.time || a.strength - b.strength);

  // final order and ids
  drafts.sort((a, b) => a.start - b.start || a.registerIndex - b.registerIndex || a.end - b.end || cmp(a.light, b.light));
  const effects: Effect[] = drafts.map(d => ({
    id: input.newId(),
    lightId: d.light,
    startTime: d.start,
    endTime: d.end,
    type: EffectType.Color,
    parameters: d.parameters
  }));

  // report
  const keptBySection = plans.map(() => new Set<number>());
  const notes: PianoKeysNoteCue[] = kept.map(c => {
    keptBySection[c.sectionPos].add(c.register);
    return {
      time: round3(c.time),
      lightId: c.lightId,
      register: c.register,
      sectionIndex: plans[c.sectionPos].index,
      brightness: brightnessOf(c),
      strength: c.strength,
      ...(c.pitchHz !== undefined ? { pitchHz: c.pitchHz } : {}),
      mode: c.mode
    };
  });
  const keptCount = plans.map(() => 0);
  for (const c of kept) keptCount[c.sectionPos]++;
  plans.forEach((plan, pos) => {
    plan.report.kept = keptCount[pos];
    plan.report.registersUsed = keptBySection[pos].size;
    if (plan.report.status === 'played' && keptCount[pos] === 0) {
      plan.report.status = 'skipped';
      plan.report.reason = `All ${plan.report.qualifying} notes were dropped by the rate limits or the call budget.`;
    }
  });
  const claimed: PianoKeysClaimedSpan[] = [];
  const claimedKeys = new Set<string>();
  const claim = (sectionPos: number, lightId: string, pieceIndex: number) => {
    const key = `${sectionPos}|${lightId}|${pieceIndex}`;
    if (claimedKeys.has(key)) return;
    claimedKeys.add(key);
    const piece = (plans[sectionPos].pieces.get(lightId) as Piece[])[pieceIndex];
    claimed.push({ lightId, sectionIndex: plans[sectionPos].index, startTime: round3(piece.start), endTime: round3(piece.end) });
  };
  for (const c of kept) claim(c.sectionPos, c.lightId, c.piece);
  if (restIdle) {
    const played = new Set(kept.map(c => c.sectionPos));
    plans.forEach((plan, sectionPos) => {
      if (!played.has(sectionPos)) return;
      for (const stage of roles.stage) (plan.pieces.get(stage.lightId) ?? []).forEach((_, pieceIndex) => claim(sectionPos, stage.lightId, pieceIndex));
    });
  }
  claimed.sort((a, b) => a.startTime - b.startTime || cmp(a.lightId, b.lightId));

  const droppedBy = emptyDropped();
  for (const row of plans.map(p => p.report)) for (const r of Object.keys(droppedBy) as PianoKeysDropReason[]) droppedBy[r] += row.droppedBy[r];
  const stageIds = new Set(roles.stage.map(s => s.lightId));
  const cueStartsByLight = new Map<string, number[]>();
  for (const e of effects) {
    if (!stageIds.has(e.lightId)) continue;
    const list = cueStartsByLight.get(e.lightId);
    if (list) list.push(e.startTime);
    else cueStartsByLight.set(e.lightId, [e.startTime]);
  }
  const keptTimesByLight = new Map<string, number[]>();
  for (const c of kept) {
    const list = keptTimesByLight.get(c.lightId);
    if (list) list.push(c.time);
    else keptTimesByLight.set(c.lightId, [c.time]);
  }
  const peakCalls = Math.max(0, ...[...cueStartsByLight.values()].map(times => peakPerSecond(times)));
  const peakNotes = Math.max(0, ...[...keptTimesByLight.values()].map(times => peakPerSecond(times)));
  const reportRows = plans.map(p => p.report).sort((a, b) => a.index - b.index);
  const playable = reportRows.filter(r => r.status === 'played').length;
  const totals: PianoKeysReport['totals'] = {
    onsets: reportRows.reduce((s, r) => s + r.onsets, 0),
    qualifying: reportRows.reduce((s, r) => s + r.qualifying, 0),
    kept: kept.length,
    dropped: reportRows.reduce((s, r) => s + r.dropped, 0),
    droppedBy,
    sectionsPlayed: playable,
    sectionsSkipped: reportRows.length - playable,
    fallbackSections: reportRows.filter(r => r.fallback && r.status === 'played').length,
    calls: effects.length,
    callCeiling: input.callCeiling,
    peakNotesPerLightPerSec: peakNotes,
    peakCallsPerLightPerSec: peakCalls,
    peakNotesTotalPerSec: peakPerSecond(kept.map(c => c.time))
  };

  let status: PianoKeysStatus = 'ok';
  let reason = '';
  if (candidates.length === 0) {
    status = 'no_playable_sections';
    reason = 'No section has enough notes with a usable pitch or band tilt, so no keys are played.';
  } else if (effects.length === 0) {
    status = 'no_budget';
    reason = `The call budget (${input.callCeiling}) leaves no room for any note.`;
  }
  return {
    ok: status === 'ok',
    status,
    reason,
    effects,
    claimed,
    stage: roles.stage,
    excluded: roles.excluded,
    notes,
    droppedNotes,
    report: { sections: reportRows, totals, warnings }
  };
}
