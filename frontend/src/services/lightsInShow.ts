/**
 * "In show": a light can be left out of every show without deleting it (`Light.inShow`, optional, default `true`).
 * A light with `inShow === false` stays in the lights list, the 3D house, scans and the light editor, but the show never
 * touches it: no cues are planned for it, the export has no steps for it (not even the start and end turn-off), and
 * the call estimate does not count it.
 *
 * Pure (no Vue, no browser globals): the planner entry (`planShow`), the exporter entry (`yamlGenerator`), the stores,
 * the checks and the previews all use these three helpers instead of testing `inShow` themselves.
 */
import type { Light } from '../types/models';

/** True unless the light was switched out of the show (a missing or any other value counts as in the show). */
export const isInShow = (light: Pick<Light, 'inShow'>): boolean => light.inShow !== false;

/** The lights the show may use, in their original order. */
export function showLights<T extends Pick<Light, 'inShow'>>(lights: readonly T[]): T[] {
  return lights.filter(isInShow);
}

/** The lights that were switched out of the show, in their original order. */
export function lightsNotInShow<T extends Pick<Light, 'inShow'>>(lights: readonly T[]): T[] {
  return lights.filter(light => !isInShow(light));
}

/**
 * Validate `inShow` on a light that came from storage, a saved show, an imported file or an edit. Only a real boolean
 * is kept; anything else (a string, a number, `null`) is dropped, so such a light is in the show. A light that never had
 * the field (a show saved before the switch existed) stays without it, unchanged byte for byte.
 */
export function sanitizeInShow<T extends Partial<Pick<Light, 'inShow'>>>(light: T): T {
  const next = { ...light };
  if (typeof next.inShow !== 'boolean') delete next.inShow;
  return next;
}

/**
 * Loading a saved show replaces the lights with the show's copy. A show without the field (saved before the switch)
 * must not quietly bring back a light this browser switched out of the show, so that choice carries over. A show that
 * states `inShow` (true or false) wins.
 */
export function carryOverInShow<T extends Pick<Light, 'inShow'>>(loaded: T, current: Pick<Light, 'inShow'> | undefined): T {
  if (loaded.inShow === undefined && current?.inShow === false) return { ...loaded, inShow: false };
  return loaded;
}

/** A light as the generation snapshot remembers it: id (identity) and name (so the stale bar can say which light). */
export interface ShowLightRef {
  id: string;
  name: string;
}

/** The lights that are in the show right now, as the plan-settings snapshot stores them (sorted by id, so order never matters). */
export function showLightRefs(lights: readonly Pick<Light, 'id' | 'name' | 'inShow'>[]): ShowLightRef[] {
  return showLights(lights)
    .map(light => ({ id: light.id, name: light.name }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Most names the stale bar lists before it says "+N more". */
const MAX_LISTED_LIGHTS = 4;

/**
 * Which lights changed between the lights that were in the show at the last generation and the lights in it now, as
 * short phrases ("Tree off", "Roof on"). Empty when the same lights are in the show. A light that was deleted counts as
 * "off", a light that was added counts as "on".
 */
export function describeShowLightChanges(generated: readonly ShowLightRef[], current: readonly ShowLightRef[]): string[] {
  const before = new Map(generated.map(ref => [ref.id, ref.name]));
  const after = new Map(current.map(ref => [ref.id, ref.name]));
  const changes: string[] = [];
  for (const [id, name] of before) if (!after.has(id)) changes.push(`${name || id} off`);
  for (const [id, name] of after) if (!before.has(id)) changes.push(`${name || id} on`);
  if (changes.length <= MAX_LISTED_LIGHTS) return changes;
  return [...changes.slice(0, MAX_LISTED_LIGHTS), `+${changes.length - MAX_LISTED_LIGHTS} more`];
}

/** Anything with a `lightId`: a timeline cue. */
interface CueLike {
  lightId: string;
}

/** The cues split by whether the show may use them. */
export interface ShowCuePartition<T extends CueLike> {
  /** Cues of lights that are in the show (and cues whose light no longer exists, which this helper does not judge). */
  inShow: T[];
  /** Cues of a light that is now switched out of the show: stale, kept in the timeline until the next generation. */
  hidden: T[];
  /** Stale cue count per excluded light id (only lights that have some). */
  hiddenByLight: Map<string, number>;
}

/**
 * THE one place that decides which timeline cues count. A cue generated while its light was in the show stays in the
 * timeline store after the light is switched out (the next generation removes it), so every reader that counts cues,
 * estimates calls, previews the show or draws a row goes through this instead of reading the raw effect list.
 */
export function partitionShowCues<T extends CueLike>(effects: readonly T[], lights: readonly Pick<Light, 'id' | 'inShow'>[]): ShowCuePartition<T> {
  const excludedIds = new Set(lightsNotInShow(lights).map(light => light.id));
  if (excludedIds.size === 0) return { inShow: [...effects], hidden: [], hiddenByLight: new Map() };
  const inShow: T[] = [];
  const hidden: T[] = [];
  const hiddenByLight = new Map<string, number>();
  for (const effect of effects) {
    if (excludedIds.has(effect.lightId)) {
      hidden.push(effect);
      hiddenByLight.set(effect.lightId, (hiddenByLight.get(effect.lightId) ?? 0) + 1);
    } else {
      inShow.push(effect);
    }
  }
  return { inShow, hidden, hiddenByLight };
}

/**
 * The 3D hover tooltip for a fixture: its label, plus "not in show" when the lights placed on it were switched out of the
 * show (all of them: `Label: not in show`; some of them: `Label (Tree: not in show)`).
 */
export function hoverLabelWithShowState(label: string, fixtureLights: readonly Pick<Light, 'name' | 'inShow'>[]): string {
  const out = lightsNotInShow(fixtureLights);
  if (out.length === 0) return label;
  if (out.length === fixtureLights.length) return `${label}: ${notInShowLabel()}`;
  return `${label} (${out.map(light => light.name).join(', ')}: ${notInShowLabel()})`;
}

/** "N of M" for the pulse group summary: M counts only the lights that are in the show (an excluded light can never pulse). */
export function pulseGroupCountText(participantCount: number, lights: readonly Pick<Light, 'inShow'>[]): string {
  return `${participantCount} of ${showLights(lights).length}`;
}

/** The tag on a timeline row (and the 2D / 3D label) of a light that is not in the show; says so when stale cues are hidden. */
export function notInShowLabel(hiddenCueCount = 0): string {
  return hiddenCueCount > 0 ? 'not in show (stale cues hidden)' : 'not in show';
}

/** The text in the empty lane of a light that is not in the show. */
export function notInShowLaneText(hiddenCueCount = 0): string {
  return hiddenCueCount > 0
    ? `${hiddenCueCount} stale cue${hiddenCueCount === 1 ? '' : 's'} hidden: not counted or exported, removed on the next Regenerate`
    : 'No cues: this light is not in the show (switch it on in Step 2)';
}

/** The cues the show may use (see `partitionShowCues`). */
export function cuesInShow<T extends CueLike>(effects: readonly T[], lights: readonly Pick<Light, 'id' | 'inShow'>[]): T[] {
  return partitionShowCues(effects, lights).inShow;
}
