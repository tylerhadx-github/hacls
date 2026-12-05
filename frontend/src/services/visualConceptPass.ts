/**
 * Visual concepts in the planner (ADR-010, Slice 1b): the `applyVisualConcepts` pass that `planShowDetailed` runs on a finished
 * planned show, AFTER the palette-locked choreography, density thinning and transport spacing and BEFORE Pulse Lock (and the
 * manual note chase). The note-to-strip planning itself is `visualConceptPianoKeys.ts` (pure, Slice 1a); this file is the integration:
 *
 *  - the setting (`VisualConceptMode`, `off` by default; saved with the show only when not `off`);
 *  - the section colours (what the choreographer shows on the strips in each section), the energy tiers, the shared call budget;
 *  - the splice: on every span the concept claims, the planner's own cues for that light are cut away (a plain colour cue is trimmed,
 *    a scene or device-effect cue is dropped) and the concept's cues are inserted. Every concept cue carries `parameters.visualConcept`,
 *    so Pulse Lock leaves those lights alone there (no light is driven twice), the exporter keeps the cues like pulse cues, and
 *    the saved show keeps the tag;
 *  - the call budget: concept cues and the base show share the Pulse Lock ceiling (`pulseCallCeiling`). The count is the exported
 *    script with grouping (`estimateServiceCalls`), so the budget is checked against what the exporter really writes. With Pulse Lock on,
 *    a tenth of the ceiling stays free for it (LIFX lamps and sections the concept does not play);
 *  - the report and its plain-language summary.
 *
 * Pure and deterministic: no Vue, no stores, no clock, no `Math.random`, no input mutation. Slow lights (LIFX) get no per-note cue.
 * Cloud lamps, plugs, relays and lights that are not in the show are never driven (`pianoKeysRoles`).
 */
import type { Effect, Light, TimelinePoint } from '../types/models';
import { EffectType } from '../types/models';
import { estimateServiceCalls } from './showCallEstimate';
import { pulseCallCeiling, pulseSectionTiers } from './pulseLock';
import { SECTION_EDGE_SLACK, cueBrushesSection, overlapSeconds } from './pulseSceneSections';
import type { LockedDensity } from './sceneChoreographer';
import type { ShowSection } from './songStructure';
import {
  PIANO_KEYS_MIN_CONFIDENCE,
  pianoKeysRigReason,
  pianoKeysRoles,
  planPianoKeys,
  type PianoKeysDropReason,
  type PianoKeysExcludedLight,
  type PianoKeysOnset,
  type PianoKeysReservedWindow,
  type PianoKeysResult,
  type PianoKeysRgb,
  type PianoKeysSectionReport,
  type PianoKeysStatus
} from './visualConceptPianoKeys';

// ---------------------------------------------------------------------------------------------------------------
// the setting

export type VisualConceptMode = 'off' | 'piano_keys';
export const VISUAL_CONCEPT_MODES: readonly VisualConceptMode[] = ['off', 'piano_keys'];
export const VISUAL_CONCEPT_LABELS: Record<VisualConceptMode, string> = { off: 'None', piano_keys: 'Piano keys' };
export const VISUAL_CONCEPT_HINT =
  'Each note lights the strip for its pitch register, low to high across your fast strips. Needs 2+ local fast lights.';

/** Validate untrusted input (saved shows, imported files): anything unknown is `off`. */
export const sanitizeVisualConcept = (value: unknown): VisualConceptMode =>
  value === 'piano_keys' ? 'piano_keys' : 'off';

/** `off` is the default and is never stored: a show saved without a concept is byte-identical to one saved before concepts existed. */
export const isDefaultVisualConcept = (mode: VisualConceptMode): boolean => sanitizeVisualConcept(mode) === 'off';

/**
 * The concept for a NEW song: one that came from a saved show and that the user has not changed since loading goes back to off
 * (the same rule as Pulse Lock's pulseLockForNewSong); a choice the user made is kept.
 */
export const visualConceptForNewSong = (current: VisualConceptMode, userEdited: boolean): VisualConceptMode =>
  userEdited ? sanitizeVisualConcept(current) : 'off';

/** Share of the Pulse Lock ceiling kept free for Pulse Lock when it is on (LIFX lamps and the sections the concept does not play). */
export const VISUAL_CONCEPT_PULSE_RESERVE = 0.1;

// ---------------------------------------------------------------------------------------------------------------
// rig status (the UI disables the choice with this reason)

export interface PianoKeysRigStatus {
  ok: boolean;
  /** The strips that would play, lowest register first (names). */
  stage: string[];
  excluded: PianoKeysExcludedLight[];
  /** Plain-language reason when `ok` is false. */
  reason: string;
}

/** Whether this rig can play piano keys (2+ in-show fast local colour lights), and why not. */
export function pianoKeysRigStatus(lights: readonly Light[]): PianoKeysRigStatus {
  const roles = pianoKeysRoles(lights, lights);
  return {
    ok: roles.stage.length >= 2,
    stage: roles.stage.map(s => s.name),
    excluded: roles.excluded,
    reason: pianoKeysRigReason(roles.stage.length)
  };
}

// ---------------------------------------------------------------------------------------------------------------
// report

export interface VisualConceptReport {
  mode: Exclude<VisualConceptMode, 'off'>;
  /** The concept wrote cues. */
  ok: boolean;
  status: PianoKeysStatus;
  /** Plain-language reason when nothing was written (empty otherwise). */
  reason: string;
  /** The strips, lowest register first. */
  stage: Array<{ lightId: string; name: string; register: number }>;
  excluded: PianoKeysExcludedLight[];
  /** Notes written to the show. */
  notes: number;
  /** Strips that play at least one note somewhere in the song. */
  strips: number;
  sectionsTotal: number;
  sectionsPlayed: number;
  /** Played sections that use the spectral-tilt fallback instead of pitch registers. */
  fallbackSections: number;
  /** Qualifying notes left out, in total and by reason. */
  dropped: number;
  droppedBy: Record<PianoKeysDropReason, number>;
  /** Concept cues written (one call each before grouping). */
  cues: number;
  /** The Home Assistant call ceiling, the calls of the show without the concept and with it (grouped, as exported). */
  ceiling: number;
  callsBaseGrouped: number;
  callsGrouped: number;
  /** Calls kept free for Pulse Lock. */
  pulseReserve: number;
  sections: PianoKeysSectionReport[];
  warnings: string[];
  /** The analysis has pitches but no pitch confidence (made before it existed): the UI says to re-analyse. */
  needsReanalysis: boolean;
}

const clock = (seconds: number): string => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Plain-language lines for the UI: the headline first, then what did not play and why. Empty without a report. */
export function summarizeVisualConcept(report: VisualConceptReport | null | undefined): string[] {
  if (!report) return [];
  if (!report.ok) return [`Visual concept: Piano keys did nothing: ${report.reason}`];
  const lines: string[] = [];
  const rate = report.dropped - report.droppedBy.budget - report.droppedBy.reserved;
  lines.push(
    `Visual concept: Piano keys, ${plural(report.notes, 'note')} on ${plural(report.strips, 'strip')}; ` +
      `${report.fallbackSections === 0 ? 'no section fell back to band tilt' : `${plural(report.fallbackSections, 'section')} fell back to band tilt`}; ` +
      `dropped ${report.droppedBy.budget} by the call budget` +
      (rate > 0 ? ` and ${rate} by the rate limits` : '') +
      (report.droppedBy.reserved > 0 ? `, ${report.droppedBy.reserved} left to the planner's rests, accents and scenes` : '') +
      `; grouped calls before Pulse Lock: ${report.callsGrouped} with it, ${report.callsBaseGrouped} without; ceiling ${report.ceiling}.`
  );
  for (const section of report.sections) {
    if (section.status === 'played') continue;
    lines.push(`${section.label} ${clock(section.startTime)}-${clock(section.endTime)}: ${section.reason}`);
  }
  for (const warning of report.warnings) lines.push(warning);
  return lines;
}

// ---------------------------------------------------------------------------------------------------------------
// the pass

export interface VisualConceptInput {
  mode: VisualConceptMode;
  /** The finished planned show (after thinning and transport spacing). Not mutated. */
  effects: readonly Effect[];
  /** The lights of the show (in-show only). */
  lights: readonly Light[];
  /** The whole rig, so a light's inferred 3D placement matches the 3D view. Default: `lights`. */
  allLights?: readonly Light[];
  sections: readonly ShowSection[];
  timeline: readonly TimelinePoint[];
  /** The analyzer's onsets with `pitchHz`, `pitchConfidence` and the band strengths when it has them. */
  onsets?: readonly PianoKeysOnset[];
  bpm: number;
  duration: number;
  density: LockedDensity;
  highCeiling?: boolean;
  /** Pulse Lock will run after this pass: it keeps a share of the ceiling (`VISUAL_CONCEPT_PULSE_RESERVE`). */
  pulseLockEnabled?: boolean;
  /** The palette, for a section whose strips show no plain colour (first colour, else white). */
  palette: readonly PianoKeysRgb[];
  newId: () => string;
}

export interface VisualConceptOutcome {
  effects: Effect[];
  /** Null when the mode is `off` (nothing was done). */
  report: VisualConceptReport | null;
}

const WHITE: PianoKeysRgb = { r: 255, g: 255, b: 255 };
const EPS = 1e-6;
const MAX_BUDGET_PASSES = 8;

/** A colour cue that carries no device effect: the kind the planner's strips show. */
const isPlainColourCue = (effect: Effect): boolean => {
  const p = effect.parameters;
  return (
    effect.type === EffectType.Color &&
    !!p.color &&
    !p.nativeEffectName &&
    !p.goveeMusicMode &&
    !p.lifxEffect &&
    !p.effectTheme &&
    !p.beatBlinkEnabled &&
    !p.noteChase &&
    !p.colorWord &&
    !p.pulseLock &&
    !p.visualConcept
  );
};

/**
 * Cut the planner's own cues out of every span the concept claims and add the concept's cues. A plain colour cue is trimmed to
 * what is left of it (a piece after the span keeps its parameters under a new id); a scene or device-effect cue that touches a
 * span is dropped, because the concept owns that light there. Cues of other lights, and outside the spans, are untouched.
 */
export function spliceVisualConcept(base: readonly Effect[], result: Pick<PianoKeysResult, 'claimed' | 'effects'>, newId: () => string): Effect[] {
  const spans = new Map<string, Array<{ start: number; end: number }>>();
  for (const c of result.claimed) {
    const list = spans.get(c.lightId);
    if (list) list.push({ start: c.startTime, end: c.endTime });
    else spans.set(c.lightId, [{ start: c.startTime, end: c.endTime }]);
  }
  const out: Effect[] = [];
  for (const effect of base) {
    const mine = spans.get(effect.lightId);
    if (!mine) {
      out.push(effect);
      continue;
    }
    const touching = mine.filter(s => effect.startTime < s.end - EPS && effect.endTime > s.start + EPS);
    if (touching.length === 0) {
      out.push(effect);
      continue;
    }
    if (!isPlainColourCue(effect)) {
      // a scene, music mode, LIFX effect or power cue: the concept owns the light where it belongs to a claimed section, but one that
      // only brushes a claimed span (the edge of a neighbouring section) is that neighbour's and stays verbatim
      const heaviest = Math.max(...touching.map(s => overlapSeconds(effect, { startTime: s.start, endTime: s.end })));
      if (heaviest <= SECTION_EDGE_SLACK + EPS) out.push(effect);
      continue;
    }
    let pieces: Array<{ start: number; end: number }> = [{ start: effect.startTime, end: effect.endTime }];
    for (const span of touching) {
      pieces = pieces.flatMap(piece => {
        if (piece.end <= span.start + EPS || piece.start >= span.end - EPS) return [piece];
        const left = piece.start < span.start - EPS ? [{ start: piece.start, end: span.start }] : [];
        const right = piece.end > span.end + EPS ? [{ start: span.end, end: piece.end }] : [];
        return [...left, ...right];
      });
    }
    pieces.forEach((piece, index) => {
      const same = index === 0 && Math.abs(piece.start - effect.startTime) < EPS;
      out.push({
        ...effect,
        id: same ? effect.id : newId(),
        startTime: piece.start,
        endTime: piece.end,
        parameters: { ...effect.parameters, ...(effect.parameters.color ? { color: { ...effect.parameters.color } } : {}) }
      });
    });
  }
  return [...out, ...result.effects].sort((a, b) => a.startTime - b.startTime || a.endTime - b.endTime || (a.lightId < b.lightId ? -1 : a.lightId > b.lightId ? 1 : 0));
}

/** Pure white: the colour of the choreographer's opening accent of a peak section. */
const isWhiteColour = (colour: PianoKeysRgb | undefined): boolean => !!colour && colour.r >= 250 && colour.g >= 250 && colour.b >= 250;

/** How long after a peak section starts a pure white plain cue still counts as its opening accent. */
const OPENING_ACCENT_SECONDS = 1.5;

type TieredSection = Pick<ShowSection, 'startTime' | 'endTime'> & { tier?: string; groupId?: number };

/** The pure white plain cue that opens a peak section (the white accent the choreographer puts on the first bar of a loud section). */
export const isOpeningWhiteAccent = (effect: Effect, sections: readonly TieredSection[]): boolean =>
  isPlainColourCue(effect) &&
  isWhiteColour(effect.parameters.color) &&
  sections.some(s => s.tier === 'peak' && effect.startTime >= s.startTime - SECTION_EDGE_SLACK - EPS && effect.startTime < s.startTime + OPENING_ACCENT_SECONDS);

/** A colour cue of the planner's own (a plain colour or a scene), not one of the passes after it. */
const isShownColourCue = (effect: Effect): boolean =>
  effect.type === EffectType.Color && !!effect.parameters.color && !effect.parameters.visualConcept && !effect.parameters.pulseLock && !effect.parameters.noteChase && !effect.parameters.colorWord;

/**
 * The palette colour each section shows, keyed by the section's INDEX (the pass hands the core one key per section, so a repeated
 * chorus keeps the colour the choreographer gave that very section). The colour is read from the planner's own colour cues, plain
 * or scene (a scene cue carries the section's palette colour too, and on the default Scene Choreography theme the strips run scenes),
 * never from the opening white accent of a peak section (white is a real palette colour in some themes, so only that accent is skipped):
 *  1. a cue on a stage strip at mid-section, 2. a cue on any other colour light at mid-section, 3. the cue that overlaps the section
 *  most, 4. the colour of another section of the same group. A section with none has no entry (the core then uses the palette's first colour).
 */
export function sectionColours(
  effects: readonly Effect[],
  stageIds: ReadonlySet<string>,
  sections: readonly TieredSection[]
): Map<number, PianoKeysRgb> {
  const cues = effects.filter(e => isShownColourCue(e) && !isOpeningWhiteAccent(e, sections));
  const byTime = (a: Effect, b: Effect) => a.startTime - b.startTime || (a.lightId < b.lightId ? -1 : a.lightId > b.lightId ? 1 : 0);
  const stageCues = cues.filter(e => stageIds.has(e.lightId)).sort(byTime);
  const otherCues = cues.filter(e => !stageIds.has(e.lightId)).sort(byTime);
  const own = sections.map(section => {
    const mid = (section.startTime + section.endTime) / 2;
    const covers = (e: Effect) => e.startTime <= mid && e.endTime > mid;
    const overlap = (e: Effect) => overlapSeconds(e, section);
    const hit =
      stageCues.find(covers) ??
      otherCues.find(covers) ??
      [...stageCues, ...otherCues].filter(e => overlap(e) > EPS).sort((a, b) => overlap(b) - overlap(a) || byTime(a, b))[0];
    return hit?.parameters.color ? { r: hit.parameters.color.r, g: hit.parameters.color.g, b: hit.parameters.color.b } : undefined;
  });
  const colours = new Map<number, PianoKeysRgb>();
  sections.forEach((section, index) => {
    const colour =
      own[index] ?? (section.groupId === undefined ? undefined : own.find((c, other) => c !== undefined && sections[other].groupId === section.groupId));
    if (colour) colours.set(index, { ...colour });
  });
  return colours;
}

/**
 * The windows of the stage strips that the planner's own cues keep verbatim (ADR-010 section 1.3), so the concept plays around them:
 *  - an OnOff cue (a peak's dark rest, the dark drop after a peak): the strip stays dark;
 *  - the pure white plain cue that opens a peak section (the white accent);
 *  - a scene, music mode or device-effect cue that only brushes a section by `SECTION_EDGE_SLACK` or less: it belongs to the
 *    neighbouring section, which the concept may not be playing.
 * A scene cue that overlaps a section by more than the slack belongs to it, and is replaced where the concept plays it.
 */
export function conceptReservedWindows(
  effects: readonly Effect[],
  stageIds: ReadonlySet<string>,
  sections: readonly TieredSection[]
): PianoKeysReservedWindow[] {
  const out: PianoKeysReservedWindow[] = [];
  const window = (e: Effect) => out.push({ lightId: e.lightId, startTime: e.startTime, endTime: e.endTime });
  for (const effect of effects) {
    if (!stageIds.has(effect.lightId) || effect.parameters.visualConcept) continue;
    if (effect.type === EffectType.OnOff) window(effect);
    else if (isPlainColourCue(effect)) {
      if (isOpeningWhiteAccent(effect, sections)) window(effect);
    } else if (sections.some(s => overlapSeconds(effect, s) > EPS && cueBrushesSection(effect, s))) {
      window(effect);
    }
  }
  return out;
}

const emptyDroppedBy = (): Record<PianoKeysDropReason, number> => ({ min_gap: 0, light_rate: 0, total_rate: 0, budget: 0, reserved: 0 });

/** True when some onset carries a pitch but none says how sure it is: an analysis made before pitch confidence existed. */
const lacksPitchConfidence = (onsets: readonly PianoKeysOnset[]): boolean => {
  let pitched = false;
  for (const onset of onsets) {
    if (typeof onset.pitchHz === 'number' && onset.pitchHz > 0) pitched = true;
    if (typeof onset.pitchConfidence === 'number' && Number.isFinite(onset.pitchConfidence)) return false;
  }
  return pitched;
};

export const VISUAL_CONCEPT_REANALYSE_WARNING =
  'Re-analyse this song for better pitch tracking: this analysis has no pitch confidence, so every pitch is trusted equally.';

/** One try of the budget search: `ok` false means nothing was written at that size; `calls` is the real grouped count of the merged show. */
export interface BudgetTrial<T> {
  ok: boolean;
  calls: number;
  value: T;
}

/**
 * Search for the largest cue budget whose merged show still fits under `limit` calls. `run(budget)` plans at that size and
 * measures the real script. Splicing can split a group of calls, so the count is not linear: a budget that fits raises the lower
 * bound, one that overshoots lowers the upper bound, and the next try moves by the gap to the limit (never below 0), or bisects once
 * both bounds are known. A size that writes nothing ends the search, and never replaces a size that fits. Pure, deterministic.
 */
export function searchCueBudget<T>(
  limit: number,
  baseCalls: number,
  run: (budget: number) => BudgetTrial<T>,
  maxPasses: number = MAX_BUDGET_PASSES
): { best: BudgetTrial<T> | null; failure: BudgetTrial<T> | null; tried: number[] } {
  let best: BudgetTrial<T> | null = null;
  let failure: BudgetTrial<T> | null = null;
  const tried: number[] = [];
  let fits = -1; // the largest budget known to fit
  let over = Number.POSITIVE_INFINITY; // the smallest budget known to overshoot
  let budget = Math.max(0, limit - baseCalls);
  for (let pass = 0; pass < maxPasses && !tried.includes(budget); pass++) {
    tried.push(budget);
    const trial = run(budget);
    if (!trial.ok) {
      // only the first failure is kept
      failure = failure ?? trial;
      break;
    }
    const calls = trial.calls;
    if (calls <= limit) {
      if (!best || calls > best.calls) best = trial;
      fits = Math.max(fits, budget);
      if (calls === limit) break;
    } else {
      over = Math.min(over, budget);
    }
    let next = budget + (limit - calls);
    if (fits >= 0 && Number.isFinite(over)) {
      if (next <= fits || next >= over) next = Math.floor((fits + over) / 2);
    } else if (Number.isFinite(over)) {
      // nothing fits yet: move down by the excess, or halve when the excess is more than the budget
      next = next >= 1 ? Math.min(next, over - 1) : Math.floor(over / 2);
    }
    budget = Math.max(0, Math.floor(next));
    if (Number.isFinite(over) && fits >= 0 && over - fits <= 1) break;
  }
  return { best, failure, tried };
}

/** Apply the chosen visual concept to a finished planned show. `off` returns the same effects and no report. */
export function applyVisualConcepts(input: VisualConceptInput): VisualConceptOutcome {
  if (sanitizeVisualConcept(input.mode) === 'off') return { effects: input.effects as Effect[], report: null };

  const lights = [...input.lights];
  const onsets = input.onsets ?? [];
  const count = (effects: Effect[]) => estimateServiceCalls(effects, lights, input.duration, undefined, undefined, true);
  const ceiling = pulseCallCeiling(input.duration, input.density, input.highCeiling === true);
  const reserve = input.pulseLockEnabled ? Math.round(ceiling * VISUAL_CONCEPT_PULSE_RESERVE) : 0;
  const limit = Math.max(0, ceiling - reserve);
  const baseEffects = [...input.effects];
  const baseCalls = count(baseEffects);
  const tiers = pulseSectionTiers(input.sections, input.timeline);
  const roles = pianoKeysRoles(lights, input.allLights, 'ltr');
  const stageIds = new Set(roles.stage.map(s => s.lightId));
  const tieredSections = input.sections.map((section, index) => ({ ...section, tier: tiers[index] }));
  const colours = sectionColours(baseEffects, stageIds, tieredSections);
  const reserved = conceptReservedWindows(baseEffects, stageIds, tieredSections);
  const fallbackColor = input.palette[0] ?? WHITE;
  const sections = input.sections.map((section, index) => ({
    startTime: section.startTime,
    endTime: section.endTime,
    groupId: index, // one colour key per section (see `sectionColours`)
    label: section.label ?? section.sectionType,
    tier: tiers[index]
  }));

  const plan = (budget: number) =>
    planPianoKeys({
      sections,
      onsets,
      lights,
      allLights: input.allLights,
      sectionColors: colours,
      fallbackColor,
      duration: input.duration,
      bpm: input.bpm,
      callCeiling: budget,
      restIdleStrips: true,
      reserved,
      newId: input.newId
    });

  // The pass is sized in cues (one call each) but the show is exported grouped, so measure the real script (see `searchCueBudget`).
  type Trial = { result: PianoKeysResult; merged: Effect[] };
  const search = searchCueBudget<Trial>(limit, baseCalls, budget => {
    const result = plan(budget);
    if (!result.ok) return { ok: false, calls: baseCalls, value: { result, merged: baseEffects } };
    const merged = spliceVisualConcept(baseEffects, result, input.newId);
    return { ok: true, calls: count(merged), value: { result, merged } };
  });
  const best = search.best;
  const failure = search.failure;
  // every size tried went over the limit, or none could write a note: leave the show exactly as planned
  const final: Trial = best?.value ?? failure?.value ?? { result: plan(0), merged: baseEffects };
  const { result } = final;
  const wrote = result.ok && final.merged !== baseEffects;
  const used = new Set(result.notes.map(n => n.lightId));
  const totals = result.report.totals;
  const warnings = [...result.report.warnings];
  const needsReanalysis = lacksPitchConfidence(onsets);
  if (needsReanalysis) warnings.push(VISUAL_CONCEPT_REANALYSE_WARNING);
  const report: VisualConceptReport = {
    mode: 'piano_keys',
    ok: wrote,
    status: result.status,
    reason: wrote ? '' : result.reason || 'no note could be placed within the call budget.',
    stage: result.stage.map(s => ({ lightId: s.lightId, name: s.name, register: s.register })),
    excluded: result.excluded,
    notes: wrote ? totals.kept : 0,
    strips: wrote ? used.size : 0,
    sectionsTotal: input.sections.length,
    sectionsPlayed: wrote ? totals.sectionsPlayed : 0,
    fallbackSections: wrote ? totals.fallbackSections : 0,
    dropped: wrote ? totals.dropped : 0,
    droppedBy: wrote ? { ...totals.droppedBy } : emptyDroppedBy(),
    cues: wrote ? result.effects.length : 0,
    ceiling,
    callsBaseGrouped: baseCalls,
    callsGrouped: wrote && best ? best.calls : baseCalls,
    pulseReserve: reserve,
    sections: result.report.sections,
    warnings,
    needsReanalysis
  };
  if (report.notes === 0 && result.ok) {
    report.ok = false;
    report.reason = report.reason || `no note could be placed (the pass has ${Math.max(0, limit - baseCalls)} calls of room under the ${ceiling} ceiling).`;
  }
  return { effects: wrote ? final.merged : baseEffects, report };
}

/** Confidence the concept needs for a pitch to pick a strip (re-exported so the UI can say it). */
export const VISUAL_CONCEPT_MIN_PITCH_CONFIDENCE = PIANO_KEYS_MIN_CONFIDENCE;
