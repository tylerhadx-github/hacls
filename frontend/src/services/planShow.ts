import type { ColorTheme, Effect, GlobalEffect, Light, TimelinePoint } from '../types/models';
import { EffectType, LightType } from '../types/models';
import {
  LEGACY_PULSE_LOCK_SETTINGS,
  pulseParticipants,
  sanitizePulseLockSettings,
  type PulseLockReport,
  type PulseLockSettings
} from './pulseLock';
import type { PulseBand, PulseOnset } from './pulseExtractor';
import { resolveBandRoutes, sanitizePulseBand } from './pulseBandRouting';
import { lockedBudgets, lockedCueBudget, shouldLockPalette, type LockedBudgets } from './sceneChoreographer';
import { type EffectDensity } from './effectDensity';
import type { ShowSection } from './songStructure';
import { describeShowLightChanges, showLightRefs, showLights, type ShowLightRef } from './lightsInShow';
import { VISUAL_CONCEPT_LABELS, sanitizeVisualConcept, type VisualConceptMode, type VisualConceptReport } from './visualConceptPass';
import { composePlannedShow } from './showComposer';
import type { ShowMoment, MomentReport } from './momentLibrary';
import type { SongPlan } from './songPlan';

export const HOLIDAY_SCENES_THEME = 'Govee & LIFX Holiday Scenes';
/** Removed from the picker (device mic). Kept so old shows remap via `resolveColorTheme`. */
export const MUSIC_VISUALIZER_THEME = 'Hardware Music Visualizer';
export const SCENE_CHOREOGRAPHY_THEME = 'Scene Choreography';
export const ALL_OFF_THEME = 'All Off';
export const BEAT_BLINK_THEME = 'Beat Blink';
export const DYNAMIC_THEME = 'Dynamic (Frequency-Based)';

/** Old theme names no longer offered → replacement still in `COLOR_THEMES`. */
export const REMOVED_THEME_FALLBACKS: Readonly<Record<string, string>> = {
  [MUSIC_VISUALIZER_THEME]: SCENE_CHOREOGRAPHY_THEME,
};

/** Resolve a saved/selected theme name to a live `COLOR_THEMES` entry (remaps removed themes). */
export function resolveColorTheme(
  name: string | undefined | null,
  themes: readonly ColorTheme[],
  fallback: ColorTheme
): ColorTheme {
  if (!name) return fallback;
  const resolved = REMOVED_THEME_FALLBACKS[name] ?? name;
  return themes.find(t => t.name === resolved) ?? fallback;
}

/** How a theme is turned into effects. */
export type ThemeRoute = 'off' | 'native' | 'legacy' | 'planned';

/**
 * Which generator a theme uses:
 * - `off`: All Off, nothing is generated;
 * - `native`: Holiday Scenes (hardware scenes, one cue per section);
 * - `legacy`: Beat Blink and Dynamic, the per-beat generator that reacts to the audio;
 * - `planned`: every palette theme (and Scene Choreography), built from the song sections by `choreograph`.
 *
 * Removed theme names use their `REMOVED_THEME_FALLBACKS` replacement's route (never the old native path).
 */
export function routeForTheme(theme: Pick<ColorTheme, 'name' | 'colors'>): ThemeRoute {
  const name = REMOVED_THEME_FALLBACKS[theme.name] ?? theme.name;
  if (name === ALL_OFF_THEME) return 'off';
  if (name === HOLIDAY_SCENES_THEME) return 'native';
  if (name === BEAT_BLINK_THEME || name === DYNAMIC_THEME) return 'legacy';
  // Empty palette normally means Dynamic-style legacy; remapped names stay on their planned fallback.
  if (theme.colors.length === 0 && !REMOVED_THEME_FALLBACKS[theme.name]) return 'legacy';
  return 'planned';
}

/** True when a planned show of this theme keeps every cue inside the palette (plus white) under the given options. */
export function isPaletteLockedShow(theme: Pick<ColorTheme, 'name' | 'colors'>, allowDeviceEffects: boolean): boolean {
  return routeForTheme(theme) === 'planned' && theme.name !== SCENE_CHOREOGRAPHY_THEME && shouldLockPalette(theme.colors, allowDeviceEffects);
}

/**
 * Palette-locked shows are budgeted per transport by the choreographer (see `LOCKED_*` in `sceneChoreographer.ts`), not
 * thinned by the density's minimum hold: a blink on a beat is shorter than Sparse's 1 s. Density scales the cue budget
 * instead (Sparse 1x, Normal 1.5x, Dense 2x of about 8.5 cues per second of song). This is the safety net that still drops
 * a sliver cue shorter than this on a local light.
 */
export const LOCKED_THIN_HOLD = 0.25;

/**
 * The cue budget a palette-locked show gets (all lights together). Base cues and Pulse Lock now share this same
 * density-scaled locked budget (`lockedCueBudget`) so turning Pulse Lock on never collapses the base show to 285 cues.
 */
export function lockedShowCueBudget(duration: number, density: EffectDensity, _pulseLockEnabled = false): number {
  return lockedCueBudget(duration, density);
}

/** Per-transport budgets of a locked show (printed by `check:choreography`, quoted in `docs/delivery/cohesive-shows.md`). */
export function lockedShowBudgets(duration: number, sectionCount: number, density: EffectDensity): LockedBudgets {
  return lockedBudgets(duration, sectionCount, density);
}

export interface PlanShowInput {
  lights: Light[];
  timeline: TimelinePoint[];
  sections: ShowSection[];
  bpm: number;
  duration: number;
  theme: Pick<ColorTheme, 'name' | 'colors'>;
  density: EffectDensity;
  /** Scene Choreography only; palette themes always use one command per light per step. */
  premade: boolean;
  variation: number;
  allowDeviceEffects: boolean;
  /** Palette-locked shows: strip scene names the user allowed for this theme (empty or absent: no scene is used). */
  sceneAllowlist?: readonly string[];
  /** Pulse Lock settings (saved with the show). Absent or disabled: the show is exactly what it was before Pulse Lock. */
  pulseLock?: PulseLockSettings;
  /** The analyzer's onsets (with optional band fields), the evidence Pulse Lock needs. */
  onsets?: readonly PulseOnset[];
  /**
   * Visual concept (ADR-010): piano_keys plays the fast strips like a keyboard (visualConceptPass.ts). Absent or off: the show is exactly
   * what it was before concepts existed. Runs before Pulse Lock, which then leaves the lights the concept plays alone.
   */
  visualConcept?: VisualConceptMode;
  /** Accent Moments (optional). When omitted, the composer auto-suggests from the Song Plan energy arc. */
  moments?: readonly ShowMoment[];
  /** When false, skip auto Moments. Default true for new planned shows. */
  autoMoments?: boolean;
  /**
   * Palette-locked shows: put slow local lights (LIFX) in unison (with peak dark rests aligned to strips) so Pulse
   * Lock's resting cues, dark rests, and `lifx.effect_pulse` chunks coalesce into grouped LIFX calls.
   * Default: on when Pulse Lock is enabled; checks pass it to build the matching no-pulse base.
   */
  pulseLockBase?: boolean;
  newId: () => string;
}

export interface PlannedShow {
  effects: Effect[];
  /** What Pulse Lock did (null when it is not enabled). */
  pulse: PulseLockReport | null;
  /** What the visual concept did (null when none is chosen). */
  concept: VisualConceptReport | null;
  /** Contiguous Song Plan used for this generation (absent on legacy callers that only need effects). */
  songPlan?: SongPlan;
  /** Moments applied (auto or user). */
  moments?: ShowMoment[];
  momentReport?: MomentReport | null;
  /** One-sentence-per-section show plan for Director / Step 3. */
  showPlanSummary?: string;
}

/**
 * The planned show for a palette theme or Scene Choreography: choreograph, then thin LAN cues to the density's
 * minimum hold and enforce the per-transport cue spacing. Pure and deterministic: the same input gives the same
 * effects (ids come from `newId`). The caller applies note chase afterwards.
 */
export function planShow(input: PlanShowInput): Effect[] {
  return planShowDetailed(input).effects;
}

/**
 * Some exported scripts group simultaneous identical calls to local lights into one Home Assistant call
 * (`groupCalls`). Planned shows (every palette theme and Scene Choreography) and any show with Pulse Lock cues group;
 * the designer's call estimate and the YAML export both ask this one function, so the displayed count equals the
 * exported script. Beat Blink, Dynamic, and Holiday Scenes keep the earlier one-call-per-light export. Grouping never
 * changes which calls run (see `yarn check:groupedcalls`), only how many `- service:` entries hold them.
 */
export function shouldGroupCalls(show: { theme: Pick<ColorTheme, 'name' | 'colors'> | null | undefined; effects: readonly Effect[] }): boolean {
  if (show.effects.some(effect => effect.parameters.pulseLock || effect.parameters.visualConcept || effect.parameters.moment)) {
    return true;
  }
  return !!show.theme && routeForTheme(show.theme) === 'planned';
}

/**
 * Planned show via Show Composer: Song Plan → Base/Motion → Moments → thin/space → concepts → Pulse Lock.
 * Note chase / color words still run in the store after this.
 */
export function planShowDetailed(rawInput: PlanShowInput): PlannedShow {
  const composed = composePlannedShow(
    {
      lights: rawInput.lights,
      timeline: rawInput.timeline,
      sections: rawInput.sections,
      bpm: rawInput.bpm,
      duration: rawInput.duration,
      theme: rawInput.theme,
      density: rawInput.density,
      premade: rawInput.premade,
      variation: rawInput.variation,
      allowDeviceEffects: rawInput.allowDeviceEffects,
      sceneAllowlist: rawInput.sceneAllowlist,
      pulseLock: rawInput.pulseLock,
      onsets: rawInput.onsets,
      visualConcept: rawInput.visualConcept,
      pulseLockBase: rawInput.pulseLockBase,
      newId: rawInput.newId
    },
    {
      moments: rawInput.moments,
      autoMoments: rawInput.autoMoments
    }
  );
  return {
    effects: composed.effects,
    pulse: composed.pulse,
    concept: composed.concept,
    songPlan: composed.songPlan,
    moments: composed.moments,
    momentReport: composed.momentReport,
    showPlanSummary: composed.showPlanSummary
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Step 3: generation snapshot, stale detection, hand-edit detection, and dark-rest rendering data

export interface PlanSettingsSnapshot {
  /** Identifies the song/show this generation belongs to (label / duration / bpm). */
  showKey: string;
  themeName: string;
  density: EffectDensity;
  premade: boolean;
  variation: number;
  allowDeviceEffects: boolean;
  /** Sorted, deduplicated allowed strip scene names for `themeName`. */
  sceneAllowlist: string[];
  pulseLock: PulseLockSettings;
  /** The visual concept (ADR-010). Absent when none (`off`), so a snapshot saved before concepts existed, or without one, is unchanged. */
  visualConcept?: Exclude<VisualConceptMode, 'off'>;
  /**
   * Band routing only (absent when `pulseLock.bandRouting` is off or routes nothing): the band each pulsing light follows,
   * as resolved from its metadata or its own `pulseBand`, sorted by id. A change of a light's band, size, type or
   * placement therefore makes Step 3 stale. Absent on a snapshot saved before routing existed.
   */
  pulseBands?: ShowLightBand[];
  /**
   * The lights that were in the show (`Light.inShow !== false`) when this was generated (or are in it now), sorted by id.
   * Absent on a snapshot saved before the switch existed: such a snapshot cannot tell, so the lights never make it stale.
   */
  lightsInShow?: ShowLightRef[];
}

/** One light's resolved Pulse Lock band, as recorded in a generation snapshot. */
export interface ShowLightBand {
  id: string;
  name: string;
  band: PulseBand;
}

export interface GeneratedShowSnapshot {
  settings: PlanSettingsSnapshot;
  effectCount: number;
  callCount: number;
  pulsesKept: number;
  /** Deterministic FNV-1a hex hash of the generated timeline (effects + globalEffects) for hand-edit detection. */
  timelineHash: string;
}

/**
 * The song part of a generation snapshot. Built only from the analysis itself (length, tempo, how many timeline
 * points), never from a file name or a show name: those change on upload vs. reload (the audio file is gone and the
 * name is the show's) and on Rename, while the analysis is stored verbatim in the saved show, so this key is
 * the same after upload, Save, Rename and reload. Empty when nothing is analyzed.
 */
export function songKeyFor(analysis: { duration: number; bpm: number; timeline?: readonly unknown[] } | null | undefined): string {
  if (!analysis) return '';
  return `${Math.round(analysis.duration * 10)}|${Math.round(analysis.bpm)}|${analysis.timeline?.length ?? 0}`;
}

/** A copy of a restored snapshot whose song key is the song that is loaded now (a saved show always belongs to its own analysis). */
export function withSongKey(snapshot: GeneratedShowSnapshot, songKey: string): GeneratedShowSnapshot {
  return { ...snapshot, settings: { ...snapshot.settings, showKey: songKey.slice(0, 240) } };
}

/**
 * What loading a saved show does with its stored snapshot: validate it, then rewrite its song key to the song that
 * is loaded now (the saved show carries its own analysis, so the snapshot always belongs to it). Undefined when the
 * stored value is not a usable snapshot. `loadShowIntoDesigner` goes through the store's `setLastGenerated`, which calls this.
 */
export function restoreGeneratedSnapshot(
  stored: unknown,
  analysis: { duration: number; bpm: number; timeline?: readonly unknown[] } | null | undefined
): GeneratedShowSnapshot | undefined {
  const parsed = sanitizeGeneratedShowSnapshot(stored);
  return parsed ? withSongKey(parsed, songKeyFor(analysis)) : undefined;
}

const VALID_DENSITIES: readonly EffectDensity[] = ['sparse', 'normal', 'dense'];
const DENSITY_LABELS_SHORT: Record<EffectDensity, string> = { sparse: 'Sparse', normal: 'Normal', dense: 'Dense' };

const normalizeSceneAllowlist = (list: readonly string[] | undefined): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list ?? []) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim().slice(0, 120);
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(trimmed);
    }
    if (out.length >= 100) break;
  }
  return out.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
};

const clampVariation = (v: unknown): number => {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : 1;
  return Math.min(3, Math.max(1, n));
};

/** Validate a stored `lightsInShow` list: only `{ id, name }` strings, deduplicated, sorted by id. Anything else is "not recorded". */
const normalizeLightsInShow = (list: unknown): ShowLightRef[] | undefined => {
  if (!Array.isArray(list)) return undefined;
  const byId = new Map<string, ShowLightRef>();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const { id, name } = item as Record<string, unknown>;
    if (typeof id !== 'string' || !id || byId.has(id)) continue;
    byId.set(id, { id: id.slice(0, 120), name: typeof name === 'string' ? name.slice(0, 120) : '' });
    if (byId.size >= 500) break;
  }
  return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
};

/** Validate a stored `pulseBands` list: `{ id, name, band }` with a known band, deduplicated, sorted by id. Empty or invalid is "none". */
const normalizePulseBands = (list: unknown): ShowLightBand[] | undefined => {
  if (!Array.isArray(list)) return undefined;
  const byId = new Map<string, ShowLightBand>();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const { id, name, band } = item as Record<string, unknown>;
    const safeBand = sanitizePulseBand(band);
    if (typeof id !== 'string' || !id || byId.has(id) || safeBand === undefined) continue;
    byId.set(id, { id: id.slice(0, 120), name: typeof name === 'string' ? name.slice(0, 120) : '', band: safeBand });
    if (byId.size >= 500) break;
  }
  return byId.size > 0 ? [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) : undefined;
};

export function normalizePlanSettings(input: Partial<PlanSettingsSnapshot> | null | undefined): PlanSettingsSnapshot {
  const raw = input ?? {};
  const lightsInShow = normalizeLightsInShow(raw.lightsInShow);
  const pulseBands = normalizePulseBands(raw.pulseBands);
  const visualConcept = sanitizeVisualConcept(raw.visualConcept);
  const density =
    typeof raw.density === 'string' && (VALID_DENSITIES as readonly string[]).includes(raw.density)
      ? (raw.density as EffectDensity)
      : 'sparse';
  return {
    showKey: typeof raw.showKey === 'string' ? raw.showKey.slice(0, 240) : '',
    themeName: typeof raw.themeName === 'string' ? raw.themeName.slice(0, 120) : '',
    density,
    premade: raw.premade !== false,
    variation: clampVariation(raw.variation),
    allowDeviceEffects: raw.allowDeviceEffects === true,
    sceneAllowlist: normalizeSceneAllowlist(raw.sceneAllowlist),
    pulseLock: sanitizePulseLockSettings(raw.pulseLock ?? LEGACY_PULSE_LOCK_SETTINGS), // a snapshot without pulse info is an old one: off
    ...(visualConcept === 'piano_keys' ? { visualConcept } : {}),
    ...(pulseBands ? { pulseBands } : {}),
    ...(lightsInShow ? { lightsInShow } : {})
  };
}

/** The Step 3 controls plus the loaded song and the lights, as they go into a generation snapshot. */
export interface PlanSettingsInput {
  /** `songKeyFor(analysis)` of the loaded song. */
  songKey: string;
  themeName: string;
  density: EffectDensity;
  premade: boolean;
  variation: number;
  allowDeviceEffects: boolean;
  pulseLock: PulseLockSettings;
  /** The visual concept chosen in Step 3 (absent: none). */
  visualConcept?: VisualConceptMode;
  /** The allowed strip scenes of `themeName` (already picked from the per-theme map). */
  sceneAllowlist: readonly string[];
  /** Full lights are needed only for band routing (type, entity, 3D placement); a bare `{ id, name, inShow }` is enough otherwise. */
  lights: readonly (Pick<Light, 'id' | 'name' | 'inShow'> & Partial<Light>)[];
}

/** The band each pulsing light follows now (what `applyPulseLock` will resolve), for the generation snapshot. */
function pulseBandRefs(settings: PulseLockSettings, lights: PlanSettingsInput['lights']): ShowLightBand[] | undefined {
  // Pulse Lock off: nothing is routed, so a band edit must not make Step 3 look stale
  if (!settings.enabled || !settings.bandRouting || settings.bandRouting === 'off') return undefined;
  const full = lights.filter((l): l is Light => typeof l.type === 'string' && typeof l.entityId === 'string');
  const inShow = showLights(full);
  // placements are resolved over the whole rig, as the 3D view and `applyPulseLock` do
  const routes = resolveBandRoutes(pulseParticipants(inShow, settings), settings.bandRouting, full);
  if (!routes) return undefined;
  return [...routes.values()].map(r => ({ id: r.lightId, name: inShow.find(l => l.id === r.lightId)?.name ?? '', band: r.band }));
}

/**
 * THE one builder of a plan-settings snapshot: the store uses it both for "the settings now" (stale check) and for "the
 * settings this generation used", so the two can never be built differently.
 */
export function planSettingsFor(input: PlanSettingsInput): PlanSettingsSnapshot {
  return normalizePlanSettings({
    showKey: input.songKey,
    themeName: input.themeName,
    density: input.density,
    premade: input.premade,
    variation: input.variation,
    allowDeviceEffects: input.allowDeviceEffects,
    sceneAllowlist: [...input.sceneAllowlist],
    pulseLock: input.pulseLock,
    visualConcept: sanitizeVisualConcept(input.visualConcept) === 'off' ? undefined : 'piano_keys',
    pulseBands: pulseBandRefs(sanitizePulseLockSettings(input.pulseLock), input.lights),
    lightsInShow: showLightRefs(input.lights)
  });
}

/** Validate untrusted snapshot data from saved shows / `.lightshow.json`. Returns undefined when invalid. */
export function sanitizeGeneratedShowSnapshot(value: unknown): GeneratedShowSnapshot | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  if (!raw.settings || typeof raw.settings !== 'object') return undefined;
  const settings = normalizePlanSettings(raw.settings as Partial<PlanSettingsSnapshot>);
  if (!settings.themeName) return undefined;
  const nonNegInt = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0);
  const hash = typeof raw.timelineHash === 'string' && /^[0-9a-f]{8,64}$/i.test(raw.timelineHash) ? raw.timelineHash.toLowerCase() : '';
  if (!hash) return undefined;
  return {
    settings,
    effectCount: nonNegInt(raw.effectCount),
    callCount: nonNegInt(raw.callCount),
    pulsesKept: nonNegInt(raw.pulsesKept),
    timelineHash: hash
  };
}

/** Deterministic list of settings that differ between the last generation and the current controls. */
export function diffPlanSettings(generated: PlanSettingsSnapshot, current: PlanSettingsSnapshot): string[] {
  const a = normalizePlanSettings(generated);
  const b = normalizePlanSettings(current);
  const diffs: string[] = [];
  if (a.showKey !== b.showKey) diffs.push('song');
  if (a.themeName !== b.themeName) diffs.push('theme');
  if (a.density !== b.density) diffs.push('density');
  if (a.themeName === SCENE_CHOREOGRAPHY_THEME && b.themeName === SCENE_CHOREOGRAPHY_THEME && a.premade !== b.premade) {
    diffs.push('premade');
  }
  if (a.variation !== b.variation) diffs.push('variation');
  if (a.allowDeviceEffects !== b.allowDeviceEffects) diffs.push('device effects');
  if (JSON.stringify(a.sceneAllowlist.map(s => s.toLowerCase())) !== JSON.stringify(b.sceneAllowlist.map(s => s.toLowerCase()))) {
    diffs.push('allowed scenes');
  }
  if (JSON.stringify(a.pulseLock) !== JSON.stringify(b.pulseLock)) {
    diffs.push('pulse lock');
  }
  if ((a.visualConcept ?? 'off') !== (b.visualConcept ?? 'off')) diffs.push('visual concept');
  // Band routing: a light's resolved band changed (its own setting, its size, type or placement). Absent on both: nothing to compare.
  if (JSON.stringify((a.pulseBands ?? []).map(x => [x.id, x.band])) !== JSON.stringify((b.pulseBands ?? []).map(x => [x.id, x.band]))) {
    const before = new Map((a.pulseBands ?? []).map(x => [x.id, x.band] as const));
    const after = new Map((b.pulseBands ?? []).map(x => [x.id, x.band] as const));
    const names = [...new Set([...before.keys(), ...after.keys()])]
      .filter(id => before.get(id) !== after.get(id))
      .map(id => (b.pulseBands ?? []).find(x => x.id === id)?.name || (a.pulseBands ?? []).find(x => x.id === id)?.name || id);
    diffs.push(`pulse bands (${names.slice(0, 4).join(', ')}${names.length > 4 ? `, +${names.length - 4} more` : ''})`);
  }
  // Only when both sides recorded the lights: an older snapshot without them never goes stale because of the lights.
  if (a.lightsInShow && b.lightsInShow) {
    const changed = describeShowLightChanges(a.lightsInShow, b.lightsInShow);
    if (changed.length > 0) diffs.push(`lights in show (${changed.join(', ')})`);
  }
  return diffs;
}

export function arePlanSettingsEqual(a: PlanSettingsSnapshot, b: PlanSettingsSnapshot): boolean {
  return diffPlanSettings(a, b).length === 0;
}

/**
 * Order two strings by Unicode code point (not UTF-16 unit, not locale), so the hash never depends on the browser's
 * language settings. For the ASCII camelCase parameter keys the cues use this is the same order `localeCompare` gave.
 */
export const compareByCodePoint = (a: string, b: string): number => {
  if (a === b) return 0;
  const x = Array.from(a);
  const y = Array.from(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) {
    const cx = x[i].codePointAt(0) as number;
    const cy = y[i].codePointAt(0) as number;
    if (cx !== cy) return cx < cy ? -1 : 1;
  }
  return x.length < y.length ? -1 : x.length > y.length ? 1 : 0;
};

const canonicalJson = (value: unknown): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => compareByCodePoint(a, b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
};

const fnv1aHex = (text: string): string => {
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch ^ (i & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }
  return ((h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0'));
};

/**
 * Deterministic hash of the timeline's cues and global effects (ids ignored, times rounded to 1 ms).
 * Any effect added, moved, resized, deleted, or modified changes the hash.
 */
export function computeTimelineHash(effects: readonly Effect[], globalEffects: readonly GlobalEffect[] = []): string {
  const roundMs = (t: number) => Math.round(t * 1000);
  const normEffects = effects
    .map(e => `${e.lightId}|${roundMs(e.startTime)}|${roundMs(e.endTime)}|${e.type}|${canonicalJson(e.parameters)}`)
    .sort();
  const normGlobals = globalEffects
    .map(g => `${roundMs(g.startTime)}|${roundMs(g.endTime)}|${g.globalEffectType}|${g.affectsAllLights ? 1 : 0}|${canonicalJson(g.lightTypeFilter ?? [])}|${canonicalJson(g.spatialParameters)}`)
    .sort();
  return fnv1aHex(`E:${normEffects.join('\n')}\nG:${normGlobals.join('\n')}`);
}

/**
 * Fingerprint of everything the YAML exporter reads from the designer: the lights (including In show), the cues, the
 * global effects and the theme. The exporter panel records it at Generate and marks its output stale when it differs,
 * so YAML that no longer matches the show is never copied or deployed by mistake.
 */
export function exportSourceSignature(
  lights: readonly unknown[],
  effects: readonly Effect[],
  globalEffects: readonly GlobalEffect[],
  themeName: string
): string {
  return `${fnv1aHex(JSON.stringify(lights))}|${computeTimelineHash(effects, globalEffects)}|${themeName}`;
}

/** True when the current timeline differs from the last generated timeline (or was loaded without a snapshot). */
export function hasTimelineHandEdits(
  effects: readonly Effect[],
  globalEffects: readonly GlobalEffect[],
  lastGenerated: GeneratedShowSnapshot | null
): boolean {
  if (!lastGenerated) return effects.length > 0 || globalEffects.length > 0;
  return computeTimelineHash(effects, globalEffects) !== lastGenerated.timelineHash;
}

/** One-line summary of the LAST generated show so the user always knows which settings produced what is on screen. */
export function formatGeneratedShowSummary(
  snapshot: GeneratedShowSnapshot | null,
  fallback?: { effectCount: number; callCount: number },
  /** The visual concept's report for what is on screen: when it says the concept did nothing, the summary marks it inactive. */
  concept?: { ok: boolean } | null
): string {
  if (!snapshot) {
    if (!fallback) return '';
    return `Loaded show · ${fallback.effectCount} effects · ${fallback.callCount} calls (generation settings not recorded)`;
  }
  const { settings } = snapshot;
  const densityLabel = DENSITY_LABELS_SHORT[settings.density] ?? settings.density;
  const pulsePart = settings.pulseLock.enabled
    ? `Pulse lock on (${snapshot.pulsesKept} pulse${snapshot.pulsesKept === 1 ? '' : 's'})`
    : 'Pulse lock off';
  const conceptPart = settings.visualConcept
    ? ` · Visual concept: ${VISUAL_CONCEPT_LABELS[settings.visualConcept]}${concept && !concept.ok ? ' (inactive)' : ''}`
    : '';
  return (
    `Last generated: ${settings.themeName} · ${snapshot.effectCount} effects · ${snapshot.callCount} calls · ` +
    `${densityLabel} · Variation ${settings.variation} · ${pulsePart}${conceptPart}`
  );
}

/** True when a cue turns a non-switch light off (a dark rest or drop cue). */
export function isDarkRestCue(effect: Pick<Effect, 'type' | 'parameters'>, light?: Pick<Light, 'type'>): boolean {
  if (light?.type === LightType.GeenioSocket) return false;
  if (effect.type === EffectType.OnOff) return effect.parameters.state === false;
  if (effect.type === EffectType.Color || effect.type === EffectType.Brightness) {
    return (effect.parameters.brightness ?? 100) <= 0;
  }
  return false;
}

/** Honest dark/dim styling for dark rest cues on the timeline (never default blue). */
export const DARK_REST_BLOCK_COLOR = '#1f2430';
export const DARK_REST_HATCH = 'repeating-linear-gradient(135deg, rgba(255, 255, 255, 0.12) 0 4px, rgba(0, 0, 0, 0.25) 4px 8px)';
