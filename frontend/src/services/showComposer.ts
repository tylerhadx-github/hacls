/**
 * Show Composer — Base + Motion (choreograph) then Accent Moments, then one thin/space pass,
 * then optional visual concepts and Pulse Lock, then palette-locked strip motion (Scroll/Wave).
 * Keeps planned shows deterministic.
 *
 * Deliberately does not import `planShow.ts` (that module calls into this one).
 */
import type { ColorTheme, Effect, Light, TimelinePoint } from '../types/models';
import { choreograph, lockedCueBudget, shouldLockPalette } from './sceneChoreographer';
import { thinLocalEffects, EFFECT_DENSITY_MIN_HOLD, type EffectDensity } from './effectDensity';
import { enforceTransportSpacing } from './transportLimiter';
import { applyVisualConcepts, sanitizeVisualConcept, type VisualConceptMode, type VisualConceptReport } from './visualConceptPass';
import { applyPulseLock, type PulseLockReport, type PulseLockSettings } from './pulseLock';
import type { PulseOnset } from './pulseExtractor';
import { showLights } from './lightsInShow';
import { buildSongPlan, formatSongPlanSummary, type SongPlan } from './songPlan';
import {
  applyMoments,
  suggestMoments,
  sanitizeMoments,
  type MomentReport,
  type ShowMoment
} from './momentLibrary';
import { applyLockedStripMotion } from './lockedStripMotion';
import type { ShowSection } from './songStructure';

const SCENE_CHOREOGRAPHY_THEME = 'Scene Choreography';
/** Safety net for locked shows (same as planShow.LOCKED_THIN_HOLD). */
const LOCKED_THIN_HOLD = 0.25;

export interface ComposerInput {
  lights: Light[];
  timeline: TimelinePoint[];
  sections: ShowSection[];
  bpm: number;
  duration: number;
  theme: Pick<ColorTheme, 'name' | 'colors'>;
  density: EffectDensity;
  premade: boolean;
  variation: number;
  allowDeviceEffects: boolean;
  sceneAllowlist?: readonly string[];
  pulseLock?: PulseLockSettings;
  onsets?: readonly PulseOnset[];
  visualConcept?: VisualConceptMode;
  pulseLockBase?: boolean;
  newId: () => string;
}

export interface ComposedShow {
  effects: Effect[];
  pulse: PulseLockReport | null;
  concept: VisualConceptReport | null;
  songPlan: SongPlan;
  moments: ShowMoment[];
  momentReport: MomentReport | null;
  /** One sentence per section for Director / Step 3. */
  showPlanSummary: string;
}

export interface ComposeOptions {
  /** Pre-accepted or user-edited moments; when omitted, auto-suggest from the Song Plan. */
  moments?: readonly ShowMoment[];
  /** When true (default), invent Moments from the energy arc if none provided. */
  autoMoments?: boolean;
}

/**
 * Full planned-show compose path.
 * Order: Song Plan → choreograph (base+motion) → Moments → thin → space → concepts → Pulse Lock → strip motion.
 */
export function composePlannedShow(rawInput: ComposerInput, options: ComposeOptions = {}): ComposedShow {
  const input: ComposerInput = { ...rawInput, lights: showLights(rawInput.lights) };
  const songPlan = buildSongPlan({
    timeline: input.timeline,
    duration: input.duration,
    bpm: input.bpm,
    sections: input.sections,
    onsets: input.onsets
  });
  const sections: ShowSection[] = songPlan.sections;

  const isScene = input.theme.name === SCENE_CHOREOGRAPHY_THEME;
  const locked =
    !isScene &&
    input.theme.colors.length > 0 &&
    shouldLockPalette(input.theme.colors, input.allowDeviceEffects);
  const useSlowUnison = input.pulseLockBase ?? !!input.pulseLock?.enabled;

  const baseMotion = choreograph({
    lights: input.lights,
    timeline: input.timeline,
    sections,
    bpm: input.bpm,
    duration: input.duration,
    palette: input.theme.colors,
    premade: isScene ? input.premade : true,
    paletteLocked: locked,
    variation: input.variation,
    sceneAllowlist: input.sceneAllowlist,
    cueBudget: locked ? lockedCueBudget(input.duration, input.density) : undefined,
    slowUnison: useSlowUnison
  }).map(effect => ({ ...effect, id: input.newId() }));

  // Auto Moments are opt-in (`autoMoments: true`) so headless choreography checks stay on Base+Motion alone.
  const moments: ShowMoment[] =
    options.moments && options.moments.length > 0
      ? sanitizeMoments(options.moments, input.duration)
      : options.autoMoments === true
        ? suggestMoments(songPlan, input.variation)
        : [];

  const momented = applyMoments({
    effects: baseMotion,
    lights: input.lights,
    moments,
    palette: input.theme.colors,
    bpm: input.bpm,
    duration: input.duration,
    newId: input.newId
  });

  const thinned = thinLocalEffects(
    momented.effects,
    input.lights,
    locked ? LOCKED_THIN_HOLD : EFFECT_DENSITY_MIN_HOLD[input.density]
  );
  const spaced = enforceTransportSpacing(thinned, input.lights);

  const conceptual = applyVisualConcepts({
    mode: sanitizeVisualConcept(input.visualConcept),
    effects: spaced,
    lights: input.lights,
    allLights: rawInput.lights,
    sections,
    timeline: input.timeline,
    onsets: input.onsets,
    bpm: input.bpm,
    duration: input.duration,
    density: input.density,
    highCeiling: input.pulseLock?.highCeiling === true,
    pulseLockEnabled: !!input.pulseLock?.enabled,
    palette: input.theme.colors,
    newId: input.newId
  });

  const showPlanSummary = formatSongPlanSummary(songPlan, input.theme.name);

  // Strip motion after Pulse Lock (or after concepts when pulses are off): resting strip cues get
  // Scroll/Wave/PianoKeys in palette colours; flash cues stay whole-strip. Cue count unchanged.
  const withStripMotion = (effects: Effect[]): Effect[] => {
    if (!locked) return effects;
    return applyLockedStripMotion({
      effects,
      lights: input.lights,
      sections: songPlan.sections,
      palette: input.theme.colors
    }).effects;
  };

  if (!input.pulseLock?.enabled) {
    return {
      effects: withStripMotion(conceptual.effects),
      pulse: null,
      concept: conceptual.report,
      songPlan,
      moments,
      momentReport: momented.report,
      showPlanSummary
    };
  }

  const pulsed = applyPulseLock({
    effects: conceptual.effects,
    lights: input.lights,
    allLights: rawInput.lights,
    sections,
    timeline: input.timeline,
    onsets: input.onsets,
    bpm: input.bpm,
    duration: input.duration,
    density: input.density,
    settings: input.pulseLock,
    variation: input.variation,
    newId: input.newId
  });

  return {
    effects: withStripMotion(pulsed.effects),
    pulse: pulsed.report,
    concept: conceptual.report,
    songPlan,
    moments,
    momentReport: momented.report,
    showPlanSummary
  };
}

/** Build only the Song Plan summary string without composing cues (Director preview). */
export function previewShowPlanSummary(
  analysis: { timeline: TimelinePoint[]; duration: number; bpm: number; onsets?: readonly PulseOnset[] },
  sections: ShowSection[],
  theme?: Pick<ColorTheme, 'name' | 'colors'>
): string {
  const plan = buildSongPlan({
    timeline: analysis.timeline,
    duration: analysis.duration,
    bpm: analysis.bpm,
    sections,
    onsets: analysis.onsets
  });
  return formatSongPlanSummary(plan, theme?.name);
}
