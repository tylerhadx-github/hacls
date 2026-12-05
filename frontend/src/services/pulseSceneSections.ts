/**
 * Scene sections for Pulse Lock (see "Scene sections" in docs/delivery/pulse-lock.md).
 *
 * Pulse Lock lets a light sit a section out while it runs a scene or device effect: the scene brings its own motion, so
 * flashing on top of it would fight it. In Scene Choreography the strips run a hardware scene in most sections, so the
 * most visible lights ignored the notes there (one live walkthrough: hit rate 11%, 57/100).
 *
 * The setting `PulseLockSettings.sceneSections`:
 *  - `keep` (default, omitted from saved settings): exactly what Pulse Lock did before this setting existed.
 *  - `pulse`: in a section where pulse lock would be skipped ONLY because every pulse light runs a scene or device
 *    effect, a pulse light whose only device effect there is a Govee strip scene gives up that scene for that section:
 *    its scene cue becomes a plain colour cue (`plainColorFromScene`: the section colour the cue already carried, on the
 *    strip's own local entity, start never before the section start and end never after the section end or the next
 *    section's scene or music-mode cue), and the pulses run on it, but only if the strip really gets a flash there. Music modes,
 *    LIFX effects, segment patterns and other device effects are never dropped. Other sections keep their scenes.
 *
 * The scene cue is the strip's cue that starts the section, so after the swap that same cue is a colour cue at the
 * section start: the strip is not left in the scene state by this pass. The exporter sends no explicit "end scene" call
 * (a scene cue is `light.turn_on` with `effect` on the scene entity, a colour cue is `light.turn_on` with `rgb_color`
 * on the local entity, and every existing scene -> colour hand-over in the designer already relies on that); whether
 * the real strips drop the scene when the local colour call arrives is NOT verified.
 *
 * The planner's cues are not exactly on the section edges: a strip cue can start up to about half a beat before the
 * section it belongs to (the planner's beat grid, not the section list, places it). `SECTION_EDGE_SLACK` lets a cue
 * that starts or ends that close to an edge belong to the section; a neighbouring section's cue that only brushes this
 * section by no more than that is not "running a scene here".
 *
 * Pure: no Vue, no stores, no clock.
 */
import type { Effect } from '../types/models';
import { EffectType, SegmentPattern } from '../types/models';
import type { ShowSection } from './songStructure';

export type SceneSectionsMode = 'keep' | 'pulse';
export const SCENE_SECTIONS_MODES: readonly SceneSectionsMode[] = ['keep', 'pulse'];

export const SCENE_SECTIONS_LABELS: Record<SceneSectionsMode, string> = {
  keep: 'Keep scenes',
  pulse: 'Pulse on notes instead'
};

export const SCENE_SECTIONS_HINT =
  'Keep scenes: a strip that runs a scene in a section sits that section out of Pulse Lock (as before). Pulse on notes instead: where Pulse Lock would be skipped only because the pulse lights run a scene, the strip drops that scene for that section and flashes in the section colour on the local network; other sections keep their scenes.';

/**
 * How far (seconds) a cue may start before, or end after, its section's edge and still belong to that section: a bit
 * under one beat at 170 BPM. The planner's beat grid puts strip cues up to half a beat off the section list.
 */
export const SECTION_EDGE_SLACK = 0.35;
const EPS = 1e-6;

type Span = Pick<ShowSection, 'startTime' | 'endTime'>;

/**
 * True for a cue that runs a plain device scene on a strip: a colour cue carrying `nativeEffectName` and nothing else
 * that makes it a different kind of device effect (music mode, LIFX effect, effect theme, segment pattern) or a pulse,
 * note-chase or beat-blink cue.
 */
export function isDroppableSceneCue(effect: Effect): boolean {
  const p = effect.parameters;
  return (
    effect.type === EffectType.Color &&
    !!p.color &&
    !!p.nativeEffectName &&
    !p.goveeMusicMode &&
    !p.lifxEffect &&
    !p.effectTheme &&
    !(p.segmentPattern && p.segmentPattern !== SegmentPattern.None) &&
    !p.beatBlinkEnabled &&
    !p.noteChase &&
    !p.colorWord &&
    !p.pulseLock &&
    !p.visualConcept &&
    !p.pulseSpeed &&
    !p.pulseIntensity
  );
}

/** Seconds the cue overlaps the section (0 when it does not). */
export const overlapSeconds = (effect: Pick<Effect, 'startTime' | 'endTime'>, section: Span): number =>
  Math.max(0, Math.min(effect.endTime, section.endTime) - Math.max(effect.startTime, section.startTime));

/**
 * True when the cue belongs to this section: it starts no more than `SECTION_EDGE_SLACK` before the section start (and
 * before the section end) and ends no more than that after the section end.
 */
export const cueBelongsToSection = (effect: Pick<Effect, 'startTime' | 'endTime'>, section: Span): boolean =>
  effect.startTime >= section.startTime - SECTION_EDGE_SLACK - EPS &&
  effect.startTime < section.endTime - EPS &&
  effect.endTime <= section.endTime + SECTION_EDGE_SLACK + EPS;

/** True when the cue only brushes the section's edge (overlaps it by no more than the slack): it is a neighbour's cue. */
export const cueBrushesSection = (effect: Pick<Effect, 'startTime' | 'endTime'>, section: Span): boolean =>
  overlapSeconds(effect, section) <= SECTION_EDGE_SLACK + EPS;

/**
 * Where the plain colour cue that replaces a scene cue may sit, besides the section: `after` is the end of the
 * hardware-effect cue (another section's scene or music mode) that this cue follows and brushes, `before` the start of
 * the one it precedes. The plain cue never overlaps them, so a pulse can never run into a neighbour's scene.
 */
export interface SceneNeighbours {
  after?: number;
  before?: number;
}

/**
 * The plain colour cue that replaces a scene cue of `section`: same id, light, colour and brightness, no scene.
 * It starts at the cue's own start, or at the section start (or the end of the previous section's hardware cue) when
 * the cue began a little before it (the pulse pass only works on cues that start inside the section), and it ends at
 * its own end, at the section end, or at the start of the next section's hardware cue, whichever is first. Null when
 * nothing is left (end not after start): the scene stays. The colour is the one the choreographer put on the cue (the
 * section's palette colour). The exporter sends it to the strip's own local entity (`light.turn_on` with `rgb_color`),
 * never to its scene entity.
 */
export function plainColorFromScene(effect: Effect, section: Span, neighbours: SceneNeighbours = {}): Effect | null {
  const { nativeEffectName: _scene, ...rest } = effect.parameters;
  void _scene;
  const startTime = Math.max(effect.startTime, section.startTime, neighbours.after ?? Number.NEGATIVE_INFINITY);
  const endTime = Math.min(effect.endTime, section.endTime, neighbours.before ?? Number.POSITIVE_INFINITY);
  if (!(endTime > startTime + EPS)) return null;
  return {
    ...effect,
    startTime,
    endTime,
    parameters: { ...rest, color: { ...(effect.parameters.color as NonNullable<Effect['parameters']['color']>) } }
  };
}
