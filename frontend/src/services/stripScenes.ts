/**
 * LED strip scenes: which scene names a strip can run, which Home Assistant entity runs them, and how a scene cue is
 * recognised. Pure (no Vue, no network), shared by the choreographer, the exporter, the transport limiter, the stores
 * and the previews.
 *
 * A designer strip has a local entity (`entityId`, `govee_light_local`: fast solid colour, 12 scenes) and may have a
 * second entity for the same physical strip (`sceneEntityId`, wez/govee2mqtt: Govee cloud, hundreds of scenes). Solid
 * colour cues go to the local entity; scene cues go to the scene entity.
 */
import type { Effect, Light } from '../types/models';
import { getTransportType } from '../types/models';

/** An entity needs at least this many effects to be offered as a strip's scene entity. */
export const SCENE_ENTITY_MIN_EFFECTS = 100;

const MAX_SCENE_NAMES = 600;
const MAX_SCENE_NAME_LENGTH = 120;
/** Effect list entries that are not a scene. */
export const NOT_A_SCENE = /^(none|off|stop|effect_stop)$/i;
const LIGHT_ENTITY_ID = /^light\.[a-z0-9_]+$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** The effect list `govee_light_local` H6175/H6176 strips report; assumed only for those models when discovery returned no list. */
const GOVEE_LOCAL_STRIP_EFFECTS = [
  'sunrise', 'sunset', 'movie', 'dating', 'romantic', 'twinkle', 'candlelight', 'snowflake', 'energetic', 'breathe', 'crossing'
];
const KNOWN_LOCAL_STRIP_MODEL = /h6175|h6176/i;

/**
 * Names that fit purple and gold by feel (warm and royal), offered as an unchecked starter selection and only when the
 * strip actually reports them. A guess to be checked on the real strips: the designer cannot see a scene's colours.
 */
export const SCENE_STARTER_NAMES = ['Candlelight', 'Sunset', 'Romantic', 'Dating', 'Aurora-A', 'Aurora-B', 'Christmas-A', 'Christmas-B'] as const;

/** A usable scene entity id: a plain `light.` id that is not one of wez's per-segment lights. */
export const isSceneEntityId = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 120 && LIGHT_ENTITY_ID.test(value) && !/_segment(_|$)/.test(value);

/** Trim, drop blanks, non-scenes, odd names and repeats (case-insensitive); keeps the first spelling and the order. */
export function cleanSceneNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const names: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const name = item.trim();
    if (!name || name.length > MAX_SCENE_NAME_LENGTH || CONTROL_CHARS.test(name) || NOT_A_SCENE.test(name)) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(name);
    if (names.length >= MAX_SCENE_NAMES) break;
  }
  return names;
}

/** True when a discovered entity can be a strip's scene entity: a 100+ scene list and not a per-segment light. */
export function isSceneEntityCandidate(entity: { entity_id: string; friendly_name?: string; effect_list: string[] }): boolean {
  return isSceneEntityId(entity.entity_id) &&
    !/segment/i.test(entity.friendly_name ?? '') &&
    cleanSceneNames(entity.effect_list).length >= SCENE_ENTITY_MIN_EFFECTS;
}

/**
 * Drop an unusable scene entity id (and its list) from a light, and clean the list. Run on every light that comes from
 * storage, a saved show or an edit, because the id ends up in Home Assistant YAML.
 */
export function sanitizeSceneFields<T extends Partial<Pick<Light, 'entityId' | 'sceneEntityId' | 'sceneEffects'>>>(light: T): T {
  const next = { ...light };
  if (!isSceneEntityId(next.sceneEntityId) || next.sceneEntityId === next.entityId) {
    delete next.sceneEntityId;
    delete next.sceneEffects;
    return next;
  }
  const names = cleanSceneNames(next.sceneEffects);
  if (names.length > 0) next.sceneEffects = names;
  else delete next.sceneEffects;
  return next;
}

/** True when a light's scene cues go to its scene entity (a valid `sceneEntityId` that differs from the local one). */
export const hasSceneEntity = (light: Pick<Light, 'entityId' | 'sceneEntityId'>): boolean =>
  isSceneEntityId(light.sceneEntityId) && light.sceneEntityId !== light.entityId;

/** The Home Assistant entity a scene cue for this light is sent to. */
export const sceneTargetEntityId = (light: Pick<Light, 'entityId' | 'sceneEntityId'>): string =>
  hasSceneEntity(light) ? (light.sceneEntityId as string) : light.entityId;

/**
 * The scenes a strip can run: the scene entity's list when it has one, else the local entity's discovered list, else
 * (only for a local H6175/H6176 strip with no discovered list) the known `govee_light_local` list.
 */
export function stripSceneNames(light: Light): string[] {
  if (hasSceneEntity(light)) {
    const fromSceneEntity = cleanSceneNames(light.sceneEffects);
    if (fromSceneEntity.length > 0) return fromSceneEntity;
  }
  const discovered = cleanSceneNames(light.supportedEffects);
  if (discovered.length > 0) return discovered;
  return getTransportType(light) === 'local_lan' && KNOWN_LOCAL_STRIP_MODEL.test(light.entityId) ? [...GOVEE_LOCAL_STRIP_EFFECTS] : [];
}

/** Every distinct scene name across the strips (first spelling wins), in strip order. */
export function sceneNamesForStrips(strips: Light[]): string[] {
  return cleanSceneNames(strips.flatMap(stripSceneNames));
}

/** The starter names that exist in `available` (case-insensitive), spelled as `available` spells them. */
export function suggestedSceneNames(available: readonly string[]): string[] {
  const byLower = new Map(available.map(name => [name.toLowerCase(), name]));
  return SCENE_STARTER_NAMES.map(name => byLower.get(name.toLowerCase())).filter((name): name is string => !!name);
}

/** The scenes of `available` the allowlist permits (case-insensitive), in the order `available` lists them. */
export function allowedSceneNames(available: readonly string[], allowlist: readonly string[]): string[] {
  if (allowlist.length === 0) return [];
  const allowed = new Set(allowlist.map(name => name.toLowerCase()));
  return available.filter(name => allowed.has(name.toLowerCase()));
}

/** A cue that runs a device scene (not a LIFX effect or a music mode). */
export const isSceneCueParameters = (p: Effect['parameters']): boolean =>
  !!p.nativeEffectName && !p.goveeMusicMode && !p.lifxEffect;
