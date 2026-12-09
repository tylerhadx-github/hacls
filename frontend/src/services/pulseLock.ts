/**
 * Pulse Lock post-pass (Slice 3 of docs/delivery/pulse-lock.md): flash the lights on the repeating notes of a song
 * (a bell ostinato, a drum groove) inside the section's own palette colour, without changing the choreography.
 *
 * It runs on a finished planned show (after `choreograph`, density thinning and transport spacing, before the manual
 * note chase). Pure and deterministic: no Vue, no stores, no clock, no `Math.random`, no input mutation.
 *
 * What it does, per section in scope:
 *  1. `extractPulse` (Slice 1) finds the section's repeating pulse from the analyzer's onsets (selected band) and the
 *     song's beat grid. Only a locked pattern (`ostinato`) pulses; a beat-grid fallback pulses only when the user allows
 *     it; with no evidence there are no pulses.
 *  2. Every participating light (an eligible local light, in the pulse group, with a plain colour cue there) gets, for
 *     each pulse, a short full-brightness flash in the colour the choreography already shows on that light, then a
 *     resting cue in that same colour at a lower brightness. No new colour is ever introduced; the white flash that
 *     opens a loud section, the brightness ramp before a peak, scene/music/LIFX effect cues and non-colour cues are
 *     left alone. A light never has overlapping cues: the choreography's own cue is cut into pieces around the flashes.
 *  3. Flash and resting cues carry `parameters.pulseLock` (flashes also `pulseFlash`), so the exporter keeps them
 *     (no significance filter, no built-in effect window) and, with `groupCalls`, merges the simultaneous ones.
 *  4. The call budget: base cues and pulses share one density-scaled ceiling (`pulseCallCeiling`, derived from
 *     `lockedCueBudget`, 1.5x with the opt-in) counted from the real exported script with grouping. The ladder drops,
 *     in this order: calm base waves, groove brightness waves, calm sections, white strips, alternate/chase styles
 *     (back to unison if cheaper), half the pulses of groove sections, then whole section groups (a repeated chorus is
 *     kept or dropped together), least important first, then a lower pulse rate. The report says what was dropped.
 *
 * A light running a scene or device effect in a section sits that section out, unless the opt-in `sceneSections: 'pulse'`
 * applies (`pulseSceneSections.ts`): where that is the ONLY reason the section would be skipped, a strip's scene becomes a
 * plain colour cue for that section and the strip pulses.
 *
 * Eligibility: only `local_lan` lights that are not switches pulse. Cloud-only lamps (cloud_iot, spaced 2 s apart) and
 * plugs/relays never do. Hardware limits: at most 4 pulses in any second and 0.15 s between pulses (the extractor's
 * clamp), each pulse is two calls, so at most 8 calls per second for the whole group when grouped (LIFX LAN allows 20
 * messages per second per bulb; Govee LAN has no published limit, see .agents/skills/external-service-limits/limits.md).
 */
import type { Effect, Light, TimelinePoint } from '../types/models';
import { EffectTheme, EffectType, LightType, SegmentPattern, getLatencyClass, getTransportType } from '../types/models';
import { classifyLights, type LightCapability } from './lightRoles';
import { beatGrid, type ShowSection } from './songStructure';
import { extractPulse, type PulseBand, type PulseOnset, type PulseResult, type PulseSource } from './pulseExtractor';
import { estimateServiceCalls } from './showCallEstimate';
import { isInShow } from './lightsInShow';
import { BAND_ROUTING_MODES, onsetsHaveBandStrengths, resolveBandRoutes, type BandRoute, type BandRoutingMode } from './pulseBandRouting';
import { SCENE_SECTIONS_MODES, cueBelongsToSection, cueBrushesSection, isDroppableSceneCue, overlapSeconds, plainColorFromScene, type SceneNeighbours, type SceneSectionsMode } from './pulseSceneSections';
import { PULSE_HIGH_CEILING_MULTIPLIER, lockedCueBudget, type LockedDensity } from './sceneChoreographer';

// ---------------------------------------------------------------------------------------------------------------
// settings (saved inside each show file)

/** Which sections pulse: all of them (calm ones at half rate), loud sections and choruses only, or everything but calm. */
export type PulseScope = 'all' | 'peaks' | 'no_calm';
export const PULSE_SCOPES: readonly PulseScope[] = ['all', 'peaks', 'no_calm'];
export const PULSE_BANDS: readonly PulseBand[] = ['all', 'bass', 'mid', 'high'];

export interface PulseLockSettings {
  /** On for a newly generated show (`DEFAULT_PULSE_LOCK_SETTINGS`); a saved show with no stored settings is off (`LEGACY_PULSE_LOCK_SETTINGS`). */
  enabled: boolean;
  /** The pulse group: light ids. Empty means every eligible light. Ineligible ids are ignored. */
  lightIds: string[];
  scope: PulseScope;
  /** Which band's onsets to follow (needs the backend's band fields; without them it behaves as 'all'). */
  band: PulseBand;
  /**
   * Per-light band routing (`pulseBandRouting.ts`): `auto` gives each pulsing light the band of its size or role (a
   * light's own `pulseBand` wins), `manual` routes only lights with a `pulseBand`. Absent or `off` (the default): every
   * light follows `band`, exactly as before routing existed. Omitted from saved settings when off.
   */
  bandRouting?: BandRoutingMode;
  /**
   * Scene sections (`pulseSceneSections.ts`): `keep` (absent, the default) leaves a strip's scene alone, so a section whose
   * pulse lights all run a scene is skipped as before. `pulse` drops the strips' scene in exactly those sections and
   * pulses on the section colour instead. Omitted from saved settings when `keep`.
   */
  sceneSections?: SceneSectionsMode;
  /** Opt-in: allow up to the higher call ceiling for full-song pulsing. */
  highCeiling: boolean;
  /** Pulse on the beat grid in sections where no repeating pattern was found (default: no pulses without evidence). */
  allowBeatGrid: boolean;
}

/**
 * Settings of a NEW session / newly generated show: Pulse Lock on, peaks and choruses only, the default (not the opt-in
 * 1.5x) ceiling, every pulsing light follows all onsets (band routing stays opt-in). Measured on Carol of the Bells with
 * peaks scope: Pulse Lock off had 74.9% dead air and reactivity 35; on, 31.7% and 51 (`showSyncScore.ts`).
 */
export const DEFAULT_PULSE_LOCK_SETTINGS: PulseLockSettings = {
  enabled: true,
  lightIds: [],
  scope: 'peaks',
  band: 'all',
  highCeiling: false,
  allowBeatGrid: false
};

/**
 * What a saved show WITHOUT stored pulse settings means: an old show, Pulse Lock off, so re-planning it gives the cues
 * it always gave. A file that stores no `pulseLock` is read as this, never as `DEFAULT_PULSE_LOCK_SETTINGS`.
 */
export const LEGACY_PULSE_LOCK_SETTINGS: PulseLockSettings = { ...DEFAULT_PULSE_LOCK_SETTINGS, enabled: false };

/**
 * Shared Home Assistant call ceiling for base cues + pulses: follows the locked planner's per-song budget
 * (`lockedCueBudget`, about 1020 for a 2-minute Sparse song, scaled by density), or `PULSE_HIGH_CEILING_MULTIPLIER`
 * (1.5x) when the opt-in higher ceiling is enabled. Single source of truth from `sceneChoreographer.ts`.
 */
export function pulseCallCeiling(duration: number, density: LockedDensity = 'sparse', highCeiling = false): number {
  const base = lockedCueBudget(duration, density);
  return highCeiling ? Math.round(base * PULSE_HIGH_CEILING_MULTIPLIER) : base;
}

/** Reference 2-minute Sparse ceilings (computed from the planner's constants, never duplicated). */
export const PULSE_CALL_CEILING = {
  standard: pulseCallCeiling(120, 'sparse', false),
  high: pulseCallCeiling(120, 'sparse', true)
} as const;

export const callCeilingFor = (
  settings: Pick<PulseLockSettings, 'highCeiling'>,
  duration = 120,
  density: LockedDensity = 'sparse'
): number => pulseCallCeiling(duration, density, settings.highCeiling);

const MAX_GROUP_LIGHTS = 200;
const LIGHT_ID = /^[A-Za-z0-9_.:-]{1,120}$/;

/** Validate untrusted settings (saved shows, imported files). Unknown fields are dropped; anything invalid is the default. */
export function sanitizePulseLockSettings(value: unknown): PulseLockSettings {
  const raw = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const ids: string[] = [];
  if (Array.isArray(raw.lightIds)) {
    for (const id of raw.lightIds.slice(0, MAX_GROUP_LIGHTS * 2)) {
      if (typeof id === 'string' && LIGHT_ID.test(id) && !ids.includes(id)) ids.push(id);
      if (ids.length >= MAX_GROUP_LIGHTS) break;
    }
  }
  const pick = <T extends string>(v: unknown, allowed: readonly T[], fallback: T): T =>
    typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
  const routing = pick(raw.bandRouting, BAND_ROUTING_MODES, 'off');
  const sceneSections = pick(raw.sceneSections, SCENE_SECTIONS_MODES, 'keep');
  return {
    enabled: raw.enabled === true,
    lightIds: ids,
    scope: pick(raw.scope, PULSE_SCOPES, DEFAULT_PULSE_LOCK_SETTINGS.scope),
    band: pick(raw.band, PULSE_BANDS, DEFAULT_PULSE_LOCK_SETTINGS.band),
    ...(routing === 'off' ? {} : { bandRouting: routing }),
    ...(sceneSections === 'keep' ? {} : { sceneSections }),
    highCeiling: raw.highCeiling === true,
    allowBeatGrid: raw.allowBeatGrid === true
  };
}

/** The settings of a new show (Pulse Lock on, peaks). Such a show stores them explicitly: a file without them is an old show. */
export const isDefaultPulseLockSettings = (settings: PulseLockSettings): boolean =>
  JSON.stringify(sanitizePulseLockSettings(settings)) === JSON.stringify(DEFAULT_PULSE_LOCK_SETTINGS);

/** The settings a file without stored pulse settings means (Pulse Lock off). Saved files omit exactly these, so old files stay byte-identical. */
export const isLegacyPulseLockSettings = (settings: PulseLockSettings): boolean =>
  JSON.stringify(sanitizePulseLockSettings(settings)) === JSON.stringify(LEGACY_PULSE_LOCK_SETTINGS);

/**
 * The Pulse Lock settings to use when the user analyzes a NEW song. A session that opened an old saved show holds the
 * legacy "off" settings; they belong to that show, not to the new song, so a new song gets the new default (on, peaks,
 * default ceiling, routing off), but only while the user has not changed the settings since loading (`userEdited`):
 * a choice the user made is kept. Loading a saved show never calls this and is unchanged.
 */
export const pulseLockForNewSong = (current: PulseLockSettings, userEdited: boolean): PulseLockSettings =>
  !userEdited && isLegacyPulseLockSettings(current) ? { ...DEFAULT_PULSE_LOCK_SETTINGS, lightIds: [...DEFAULT_PULSE_LOCK_SETTINGS.lightIds] } : current;

// ---------------------------------------------------------------------------------------------------------------
// eligibility

export interface PulseLightInfo {
  lightId: string;
  name: string;
  eligible: boolean;
  /** Why the light never pulses (empty when it can). */
  reason: string;
}

/** A light pulses when it commands over the local network and is not a switch. Pure. */
export function pulseEligibility(light: Pick<Light, 'type' | 'transportType' | 'inShow'>): { eligible: boolean; reason: string } {
  if (!isInShow(light)) return { eligible: false, reason: 'Not in show: switched off in Step 2, so the show never touches it.' };
  if (light.type === LightType.GeenioSocket) return { eligible: false, reason: 'Smart plug or switch: on/off only, it never pulses.' };
  const transport = getTransportType(light);
  if (transport === 'cloud_iot') {
    return { eligible: false, reason: 'Cloud-only lamp (cloud_iot): its commands must stay at least 2 s apart, so it never pulses.' };
  }
  if (transport === 'relay_switch') return { eligible: false, reason: 'Relay switch: on/off only, at least 0.5 s apart, so it never pulses.' };
  return { eligible: true, reason: '' };
}

export function describePulseLights(lights: readonly Light[]): PulseLightInfo[] {
  return lights.map(light => ({ lightId: light.id, name: light.name, ...pulseEligibility(light) }));
}

/** The lights that take part: eligible ones, limited to `settings.lightIds` when non-empty (ineligible ids are dropped, yielding `[]` if none are eligible). */
export function pulseParticipants(lights: readonly Light[], settings: Pick<PulseLockSettings, 'lightIds'>): Light[] {
  const eligible = lights.filter(light => pulseEligibility(light).eligible);
  if (settings.lightIds.length === 0) return eligible;
  const chosen = new Set(settings.lightIds);
  const picked = eligible.filter(light => chosen.has(light.id));
  return picked;
}

// ---------------------------------------------------------------------------------------------------------------
// constants

export type PulseTier = 'calm' | 'groove' | 'peak';
export type PulseStyle = 'unison' | 'alternate' | 'chase';

/** Minimum seconds between discrete pulses on a slow-class light (e.g. LIFX without `effect_pulse`) in a single script. */
export const SLOW_LIGHT_MIN_PULSE_SPACING = 1.5;
/** Multi-bar chunk length for firmware `lifx.effect_pulse` (1 call per ~4 bars, re-anchored to bound bulb drift). */
const LIFX_CHUNK_BARS = 4;
const LIFX_CHUNK_MIN_SECONDS = 4.0;
const LIFX_PERIOD_MIN = 0.25;
const LIFX_PERIOD_MAX = 2.0;

/** True when a LIFX bulb reports `pulse` / `effect_pulse` so firmware pulsing can replace per-note calls. */
export function supportsLifxPulse(light: Pick<Light, 'type' | 'supportedEffects'>): boolean {
  if (light.type !== LightType.LifxBulb) return false;
  const reported = (light.supportedEffects ?? []).map(name => name.toLowerCase().replace(/^effect_/, ''));
  return reported.includes('pulse');
}

/** Brightness a pulsing light rests at between flashes, by section energy (the flash is `PULSE_FLASH_BRIGHTNESS`). */
export const PULSE_REST_BRIGHTNESS: Record<PulseTier, number> = { calm: 25, groove: 30, peak: 40 };
export const PULSE_FLASH_BRIGHTNESS = 100;
/** The flash holds this share of the gap to the next pulse, between the two limits (seconds). */
const FLASH_GAP_SHARE = 0.35;
const FLASH_MIN = 0.05;
const FLASH_MAX = 0.12;
const DECAY_SECONDS = 0.12;
/** Cue pieces shorter than this are not worth a call. */
const MIN_BASE_PIECE = 0.05;
const MIN_TAIL_PIECE = 0.03;
/** A choreography cue shorter than this is a fast base cue of its own: the light is not double-driven there. */
const MIN_PULSED_CUE = 0.5;
/** The choreographer's own one-bar brightness ramp before a peak (at least 2 s, the cloud spacing). */
const RAMP_MIN_SECONDS = 2;
/** Pulses closer than this to the end of the modifiable range are skipped. */
const END_MARGIN = 0.15;
const START_MARGIN = 0.05;
/** The rate multipliers tried when even one section group does not fit at the full rate. */
const RATE_DIVISORS = [1, 2, 3, 4, 6, 8] as const;
const EPS = 1e-6;
/** A visual concept cue must overlap a section by more than this (seconds, the cue times round to 0.001) to count as playing it. */
const CONCEPT_MIN_OVERLAP = 0.005;

const round3 = (value: number): number => Math.round(value * 1000) / 1000;
const clamp = (value: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, value));
const mean = (values: number[]): number => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);

/** Energy tier of every section, by the same rule the choreographer uses (mean volume relative to the loudest section). */
export function pulseSectionTiers(sections: readonly Pick<ShowSection, 'startTime' | 'endTime'>[], timeline: readonly TimelinePoint[]): PulseTier[] {
  const energy = sections.map(s => mean(timeline.filter(p => p.time >= s.startTime && p.time < s.endTime).map(p => p.volume)));
  const max = Math.max(1, ...energy);
  return energy.map(e => {
    const relative = e / max;
    return relative < 0.45 ? 'calm' : relative < 0.8 ? 'groove' : 'peak';
  });
}

const styleFor = (variation: number): PulseStyle => (variation === 2 ? 'alternate' : variation === 3 ? 'chase' : 'unison');

// ---------------------------------------------------------------------------------------------------------------
// report

export type PulseSectionStatus = 'pulsed' | 'no_pulse' | 'not_in_scope' | 'dropped_budget' | 'no_lights';

export interface PulseSectionReport {
  index: number;
  startTime: number;
  endTime: number;
  label: string;
  tier: PulseTier;
  groupId: number;
  status: PulseSectionStatus;
  source: PulseSource;
  /** Extractor lock confidence, 0-1 (the best rejected lock when no pattern was accepted). */
  confidence: number;
  /** Pulses the extractor found in the section (before budget thinning). */
  pulsesFound: number;
  /** Pulses written to the show. */
  pulsesKept: number;
  /** Lights that pulse in this section (the group minus lights running a scene/effect here). */
  lights: number;
  reason: string;
}

export interface PulseLockReport {
  enabled: boolean;
  /** Nothing was done for a reason that is not about sections (no lights, no onsets, no sections). */
  blocked: string;
  ceiling: number;
  style: PulseStyle;
  participants: PulseLightInfo[];
  excluded: PulseLightInfo[];
  sections: PulseSectionReport[];
  /** Pulses the extractor found in the sections in scope. */
  pulsesFound: number;
  /** Pulses removed by the design (calm sections run at half rate), not by the budget. */
  pulsesGated: number;
  /** Pulses written to the show. */
  pulsesKept: number;
  /** Planned pulses removed by the call budget. */
  pulsesDropped: number;
  /** Chosen pulses no light could take (every light's cue in the section started later, or ended first). */
  pulsesUnplaced: number;
  flashCues: number;
  /** Firmware `lifx.effect_pulse` cues written for slow-class LIFX lamps (1 call per ~4 bars instead of per-note). */
  lifxPulseCues: number;
  /** Slow-class lights without `lifx.effect_pulse` that fell back to >= 1.5 s cadence in the main script. */
  slowCadenceLights: number;
  /** True when any slow-class light participates in pulsing in the single script (blocking risk at call boundaries). */
  hasSlowLightsInMainScript: boolean;
  /** Exported calls of the show without pulses, then with them: grouped (what the exporter writes) and ungrouped. */
  callsBaseGrouped: number;
  callsBaseUngrouped: number;
  callsGrouped: number;
  callsUngrouped: number;
  /** The budget steps taken, in order (empty when everything fit). */
  budgetSteps: string[];
  /** The show without pulses already exceeds the ceiling. */
  baseOverBudget: boolean;
  /** Band routing only (absent when routing is off, so a report without routing is unchanged): the band each pulse light follows. */
  bandRoutes?: Array<{ lightId: string; name: string; band: PulseBand; source: 'manual' | 'auto' }>;
  /** Band routing only: how many times each band's pulse was extracted. One per distinct band per section in scope (cached). */
  bandExtractions?: Partial<Record<PulseBand, number>>;
  /** Band routing only: light-sections where a light's own band had no locked pattern and it followed the 'all' or global pulse. */
  bandFallbacks?: number;
  /** Set only when routing was asked for but not applied (the analysis has no per-band onsets): why, in plain words. */
  bandRoutingSkipped?: string;
  /** Scene sections `pulse` only (absent with `keep`, so a report without it is unchanged): what the setting did. */
  sceneSections?: PulseSceneSectionsReport;
}

/** What the `pulse` scene-sections setting did: the sections that gave up their strip scene, and the ones that could have. */
export interface PulseSceneSectionsReport {
  /** Sections where pulse lock would have been skipped only because the pulse lights run a scene, and a strip could switch. */
  candidates: number;
  /** Sections that really switched (their pulses survived the call budget): the strip scenes dropped there. */
  switched: Array<{ index: number; label: string; startTime: number; endTime: number; lights: string[]; scenesDropped: number }>;
}

const emptyReport = (enabled: boolean, ceiling: number, style: PulseStyle, blocked = ''): PulseLockReport => ({
  enabled,
  blocked,
  ceiling,
  style,
  participants: [],
  excluded: [],
  sections: [],
  pulsesFound: 0,
  pulsesGated: 0,
  pulsesKept: 0,
  pulsesDropped: 0,
  pulsesUnplaced: 0,
  flashCues: 0,
  lifxPulseCues: 0,
  slowCadenceLights: 0,
  hasSlowLightsInMainScript: false,
  callsBaseGrouped: 0,
  callsBaseUngrouped: 0,
  callsGrouped: 0,
  callsUngrouped: 0,
  budgetSteps: [],
  baseOverBudget: false
});

/** Why no light pulses in a section (scene lights, lights a visual concept plays, or no plain cue). */
const noLaneReason = (sat: readonly string[], driven: readonly string[]): string =>
  sat.length > 0
    ? `Every pulse light runs a scene or device effect here (${sat.join(', ')}).`
    : driven.length > 0
      ? `A visual concept plays ${driven.join(', ')} here, so Pulse Lock leaves ${driven.length === 1 ? 'it' : 'them'} alone.`
      : 'No pulse light has a plain colour cue in this section.';

const clock = (seconds: number): string => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;

/** Plain-language summary lines for the UI (and the checks): what pulsed, what did not and why, and the call counts. */
export function summarizePulseLock(report: PulseLockReport, options: { twoLane?: boolean } = {}): string[] {
  if (!report.enabled) return [];
  if (report.blocked) return [`Pulse lock did nothing: ${report.blocked}`];
  const lines: string[] = [];
  const pulsed = report.sections.filter(s => s.status === 'pulsed');
  const lights = report.participants.length;
  lines.push(
    `Pulse lock: ${report.pulsesKept} pulse${report.pulsesKept === 1 ? '' : 's'} on ${lights} light${lights === 1 ? '' : 's'} in ` +
      `${pulsed.length} of ${report.sections.length} section${report.sections.length === 1 ? '' : 's'}; ` +
      `${report.pulsesDropped} dropped by the call budget` +
      (report.pulsesGated > 0 ? `, ${report.pulsesGated} left out by the half-rate rule in calm sections` : '') +
      `; ` +
      `${report.callsGrouped} calls grouped (${report.callsUngrouped} if not grouped), the show without pulses has ${report.callsBaseGrouped}; ceiling ${report.ceiling}.`
  );
  if (report.bandRoutes && report.bandRoutes.length > 0) {
    const byBand = PULSE_BANDS.map(band => ({ band, names: report.bandRoutes!.filter(r => r.band === band).map(r => r.name) })).filter(g => g.names.length > 0);
    lines.push(
      `Band routing: ${byBand.map(g => `${g.band === 'all' ? 'all notes' : g.band}: ${g.names.join(', ')}`).join('; ')}` +
        ((report.bandFallbacks ?? 0) > 0
          ? `; ${report.bandFallbacks} light-section${report.bandFallbacks === 1 ? '' : 's'} had no locked pattern in their own band and followed another pulse instead (all notes, or the "Follow" band).`
          : '.')
    );
  }
  if (report.bandRoutingSkipped) lines.push(`Band routing was not applied: ${report.bandRoutingSkipped}`);
  if (report.sceneSections) {
    const { candidates, switched } = report.sceneSections;
    lines.push(
      `Scene sections: ${switched.length} section${switched.length === 1 ? '' : 's'} switched from scenes to pulses` +
        (switched.length > 0 ? ` (${switched.map(s => `${s.label} ${clock(s.startTime)}-${clock(s.endTime)}: ${s.lights.join(', ')}`).join('; ')})` : '') +
        (candidates > switched.length ? `; ${candidates - switched.length} more could have switched but did not (dropped by the call budget, or no pulse fell inside the strip's own cue), so they keep their scenes` : '') +
        '.'
    );
  }
  for (const section of report.sections) {
    if (section.status === 'pulsed') continue;
    if (section.status === 'not_in_scope') continue;
    lines.push(`${section.label} ${clock(section.startTime)}-${clock(section.endTime)}: ${section.reason}`);
  }
  if (report.budgetSteps.length > 0) lines.push(`Call budget: ${report.budgetSteps.join('; ')}.`);
  if (report.lifxPulseCues > 0) {
    lines.push(
      `LIFX lamps use firmware lifx.effect_pulse (${report.lifxPulseCues} multi-bar cue${report.lifxPulseCues === 1 ? '' : 's'}, 1 call per ~${LIFX_CHUNK_BARS} bars) instead of per-note calls. ` +
        (options.twoLane
          ? `Two-lane export is selected: the LIFX calls run in their own slow-lane script, so the ~360 ms LIFX blocking risk is closed (a slow call can only delay the slow lane, never a strip cue).`
          : `In a single script each LIFX call still blocks ~360 ms while HA awaits it (can briefly delay the next strip cue at chunk edges); the two-lane export mode (separate lane scripts started together) closes this.`)
    );
  }
  if (report.slowCadenceLights > 0) {
    lines.push(
      `${report.slowCadenceLights} slow-class light${report.slowCadenceLights === 1 ? '' : 's'} without lifx.effect_pulse ` +
        `${report.slowCadenceLights === 1 ? 'is' : 'are'} capped at >= ${SLOW_LIGHT_MIN_PULSE_SPACING} s between pulses ` +
        (options.twoLane ? 'and run in the slow-lane script.' : 'in the single script so fast strips are not stalled.')
    );
  }
  if (report.baseOverBudget) lines.push(`The show without pulses already has ${report.callsBaseGrouped} calls, over the ${report.ceiling} ceiling, so no pulse was added.`);
  return lines;
}

// ---------------------------------------------------------------------------------------------------------------
// the post-pass

export interface PulseLockInput {
  effects: Effect[];
  lights: Light[];
  /**
   * The whole rig (including lights switched out of the show) for band routing: the 3D placement of a light with no
   * placement of its own is inferred from where the other lights sit, so it must be resolved over the same set the 3D
   * view uses. Default: `lights`.
   */
  allLights?: readonly Light[];
  sections: ShowSection[];
  timeline: TimelinePoint[];
  /** The analyzer's onsets (with the optional band fields). Without them there is no evidence and no pulse. */
  onsets?: readonly PulseOnset[];
  bpm: number;
  duration: number;
  /** Density scales the shared base+pulse ceiling (default: sparse). */
  density?: LockedDensity;
  settings: PulseLockSettings;
  /** 1 unison, 2 alternating halves, 3 one light at a time (left to right). */
  variation: number;
  /** Makes unique ids for the cues created here. */
  newId: () => string;
  /**
   * Counts the Home Assistant calls of a candidate show. Default: the exported single script, grouped, as
   * `estimateServiceCalls(..., groupCalls = true)`; the designer's estimate and export use the same count.
   */
  countCalls?: (effects: Effect[]) => number;
}

export interface PulseLockResult {
  effects: Effect[];
  report: PulseLockReport;
}

interface SectionPlan {
  index: number;
  section: ShowSection;
  tier: PulseTier;
  groupKey: number;
  /** Pulse times at the full rate, ascending, inside the section's modifiable range. With band routing: the union of every light's stream. */
  times: number[];
  /** Band routing only: each lane light's own pulse times (same rules as `times`); absent without routing. */
  lightTimes?: ReadonlyMap<string, number[]>;
  /** Band routing only: which stream a lane light follows (`own`, `all` or `base`); lights with the same stream alternate or chase together. */
  lightStream?: ReadonlyMap<string, string>;
  /** End of the modifiable range: the section end, or one bar before it when a peak follows (the build-up ramp). */
  limit: number;
  source: PulseSource;
  confidence: number;
  /** Lights that pulse here, left to right. */
  laneIds: string[];
  /** Scene sections `pulse` only: the lane lights whose strip scene is replaced by a plain colour cue when this section is written. */
  sceneSwap?: ReadonlySet<string>;
  important: number;
  reason: string;
}

/** A section plan as chosen by the ladder: the pulse times after thinning (with band routing also each light's own thinned times). */
interface Chosen {
  plan: SectionPlan;
  times: number[];
  lightTimes?: ReadonlyMap<string, number[]>;
}

interface Config {
  style: PulseStyle;
  includeCalm: boolean;
  grooveDivisor: number;
  divisor: number;
  /** Lights that sit out (budget step: white strips, whose white flash is a second colour group). */
  leaveOut: ReadonlySet<string>;
}

const isWhite = (color: { r: number; g: number; b: number }): boolean => color.r === 255 && color.g === 255 && color.b === 255;

/**
 * True only when a pure-white cue is the short opening peak accent at a peak section's start (e.g. Advent's bar-0
 * white flash), NOT a plain white resting colour (Winter Wonderland, Candy Cane, Warm White).
 */
function isOpeningWhiteAccent(
  cue: Effect,
  section: ShowSection,
  tier: PulseTier,
  limit: number,
  isWhiteStrip: boolean
): boolean {
  if (isWhiteStrip || tier !== 'peak') return false;
  if (!isPlainColorCue(cue) || !cue.parameters.color || !isWhite(cue.parameters.color)) return false;
  if (cue.startTime > section.startTime + 0.5) return false;
  return cue.endTime < limit - 0.5 && (cue.parameters.brightness ?? 0) >= 99 && (cue.parameters.transition ?? 0) === 0;
}

/**
 * Palette-locked strip motion (Scroll/Wave with in-palette segmentColors) is preview/export metadata, not a
 * firmware rainbow/colorloop. Pulse Lock may still rewrite those cues; the exporter keeps colours in-palette.
 */
const isLockedStripMotion = (p: Effect['parameters']): boolean =>
  !!p.segmentPattern &&
  p.segmentPattern !== SegmentPattern.None &&
  (p.segmentColors?.length ?? 0) >= 2 &&
  (p.segmentPattern === SegmentPattern.Scroll ||
    p.segmentPattern === SegmentPattern.Wave ||
    p.segmentPattern === SegmentPattern.PianoKeys);

/** A cue the pass may rewrite: one plain colour cue (no scene, music mode, LIFX/segment effect, beat blink or chase). */
function isPlainColorCue(effect: Effect): boolean {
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
    !p.visualConcept && // a visual concept's cue is never merged, trimmed or rewritten by a Pulse Lock budget step
    !p.pulseSpeed &&
    !p.pulseIntensity &&
    ((!p.segmentPattern || p.segmentPattern === SegmentPattern.None) || isLockedStripMotion(p))
  );
}

const hasDeviceEffect = (effect: Effect): boolean => {
  const p = effect.parameters;
  if (isLockedStripMotion(p)) return false;
  return !!(p.nativeEffectName || p.goveeMusicMode || p.lifxEffect || p.effectTheme === EffectTheme.Rainbow || p.effectTheme === EffectTheme.Colorloop || (p.segmentPattern && p.segmentPattern !== SegmentPattern.None));
};

/**
 * Scene sections: the hardware-effect cues (another section's scene, a music mode, a LIFX effect) of the same light that
 * a plain cue standing in for `cue` must not overlap: the end of the one it follows and the start of the one it precedes.
 * The light's other scene cues that belong to the section are swapped as well, so they are not neighbours.
 */
function sceneNeighbours(lightCues: readonly Effect[], cue: Effect, section: ShowSection): SceneNeighbours {
  const out: SceneNeighbours = {};
  for (const other of lightCues) {
    if (other.id === cue.id || !hasDeviceEffect(other)) continue;
    if (isDroppableSceneCue(other) && cueBelongsToSection(other, section)) continue;
    if (other.startTime <= cue.startTime + EPS) out.after = Math.max(out.after ?? Number.NEGATIVE_INFINITY, other.endTime);
    else out.before = Math.min(out.before ?? Number.POSITIVE_INFINITY, other.startTime);
  }
  return out;
}

/** A cue the pulse pass wrote as a pulse: a discrete flash, or a firmware `lifx.effect_pulse` chunk. */
const isPulseFlashCue = (effect: Effect): boolean => (!!effect.parameters.pulseFlash && !effect.parameters.visualConcept) || (!!effect.parameters.pulseLock && effect.parameters.lifxEffect === 'pulse');

const flashes = (style: PulseStyle, rank: number, laneSize: number, k: number): boolean => {
  if (laneSize <= 1 || style === 'unison') return true;
  if (style === 'alternate') return rank % 2 === k % 2;
  return rank === k % laneSize;
};

/** Thin a pulse list to every `divisor`-th pulse (a rate multiplier, 1 keeps everything). */
const thin = (times: number[], divisor: number): number[] => (divisor <= 1 ? times : times.filter((_, i) => i % divisor === 0));

/** Sorted union of pulse-time lists (equal times once). Band routing only. */
const unionTimes = (lists: ReadonlyArray<readonly number[]>): number[] => [...new Set(lists.flat())].sort((a, b) => a - b);

/** Keep pulses separated by at least `minGap` seconds (slow-class light fallback when `lifx.effect_pulse` is absent). */
const thinByMinGap = (times: number[], minGap: number): number[] => {
  const kept: number[] = [];
  for (const t of times) {
    if (kept.length === 0 || t - kept[kept.length - 1] >= minGap - EPS) kept.push(t);
  }
  return kept;
};

/** Representative pulse period (seconds) for firmware `lifx.effect_pulse` from the section's pulse times. */
const pulsePeriodFor = (times: number[], fallback: number): number => {
  if (times.length < 2) return clamp(round3(fallback), LIFX_PERIOD_MIN, LIFX_PERIOD_MAX);
  const gaps: number[] = [];
  for (let i = 1; i < times.length; i++) {
    const gap = times[i] - times[i - 1];
    if (gap > 0.05) gaps.push(gap);
  }
  if (gaps.length === 0) return clamp(round3(fallback), LIFX_PERIOD_MIN, LIFX_PERIOD_MAX);
  gaps.sort((a, b) => a - b);
  return clamp(round3(gaps[Math.floor((gaps.length - 1) / 2)]), LIFX_PERIOD_MIN, LIFX_PERIOD_MAX);
};

type RGB = { r: number; g: number; b: number };

const sameColor = (a: RGB | undefined, b: RGB | undefined): boolean =>
  !!a && !!b && a.r === b.r && a.g === b.g && a.b === b.b;

/**
 * Lowest-priority base cue reduction (Step 1 of shared budget): in `calm` sections, collapse multi-step brightness
 * waves on local lights down to one steady hold cue per section. Returns a new list and whether anything was dropped.
 */
function dropCalmBaseWaves(
  effects: readonly Effect[],
  sections: readonly ShowSection[],
  tiers: readonly PulseTier[],
  lightById: ReadonlyMap<string, Light>,
  rampSeconds: number
): { effects: Effect[]; changed: boolean } {
  const calmRanges = sections
    .map((s, i) => ({
      section: s,
      limit: tiers[i + 1] === 'peak' ? Math.max(s.startTime, s.endTime - rampSeconds) : s.endTime
    }))
    .filter((_, i) => tiers[i] === 'calm');
  if (calmRanges.length === 0) return { effects: [...effects], changed: false };
  const result: Effect[] = [];
  let changed = false;
  const byLight = new Map<string, Effect[]>();
  for (const effect of effects) {
    const light = lightById.get(effect.lightId);
    if (!light || getTransportType(light) !== 'local_lan' || light.type === LightType.GeenioSocket) {
      result.push(effect);
      continue;
    }
    const list = byLight.get(effect.lightId);
    if (list) list.push(effect);
    else byLight.set(effect.lightId, [effect]);
  }
  for (const [, list] of byLight) {
    const sorted = [...list].sort((a, b) => a.startTime - b.startTime);
    let i = 0;
    while (i < sorted.length) {
      const cue = sorted[i];
      const calm = calmRanges.find(r => cue.startTime >= r.section.startTime - EPS && cue.startTime < r.limit - EPS);
      if (!calm || !isPlainColorCue(cue)) {
        result.push(cue);
        i++;
        continue;
      }
      let j = i + 1;
      while (
        j < sorted.length &&
        sorted[j].startTime < calm.limit - EPS &&
        isPlainColorCue(sorted[j])
      ) {
        j++;
      }
      if (j - i > 1) {
        const last = sorted[j - 1];
        result.push({
          ...cue,
          endTime: Math.max(cue.endTime, last.endTime),
          parameters: { ...cue.parameters, color: { ...cue.parameters.color! } }
        });
        changed = true;
      } else {
        result.push(cue);
      }
      i = j;
    }
  }
  return { effects: result.sort((a, b) => a.startTime - b.startTime), changed };
}

/**
 * Next-lowest-priority base cue reduction (Step 2 of shared budget): in `groove` sections, collapse consecutive
 * same-colour brightness waves (e.g. bulb/LIFX brightness chases) on local lights into a single steady hold cue.
 * Colour changes (such as strip A/B bar steps) and build-up ramp cues before peaks are kept.
 */
function dropGrooveBrightnessWaves(
  effects: readonly Effect[],
  sections: readonly ShowSection[],
  tiers: readonly PulseTier[],
  lightById: ReadonlyMap<string, Light>,
  rampSeconds: number
): { effects: Effect[]; changed: boolean } {
  const grooveRanges = sections
    .map((s, i) => ({
      section: s,
      limit: tiers[i + 1] === 'peak' ? Math.max(s.startTime, s.endTime - rampSeconds) : s.endTime
    }))
    .filter((_, i) => tiers[i] === 'groove');
  if (grooveRanges.length === 0) return { effects: [...effects], changed: false };
  const result: Effect[] = [];
  let changed = false;
  const byLight = new Map<string, Effect[]>();
  for (const effect of effects) {
    const light = lightById.get(effect.lightId);
    if (!light || getTransportType(light) !== 'local_lan' || light.type === LightType.GeenioSocket) {
      result.push(effect);
      continue;
    }
    const list = byLight.get(effect.lightId);
    if (list) list.push(effect);
    else byLight.set(effect.lightId, [effect]);
  }
  for (const [, list] of byLight) {
    const sorted = [...list].sort((a, b) => a.startTime - b.startTime);
    let i = 0;
    while (i < sorted.length) {
      const cue = sorted[i];
      const groove = grooveRanges.find(r => cue.startTime >= r.section.startTime - EPS && cue.startTime < r.limit - EPS);
      if (!groove || !isPlainColorCue(cue)) {
        result.push(cue);
        i++;
        continue;
      }
      let j = i + 1;
      while (
        j < sorted.length &&
        sorted[j].startTime < groove.limit - EPS &&
        isPlainColorCue(sorted[j]) &&
        sameColor(sorted[j].parameters.color, cue.parameters.color)
      ) {
        j++;
      }
      if (j - i > 1) {
        const last = sorted[j - 1];
        result.push({
          ...cue,
          endTime: Math.max(cue.endTime, last.endTime),
          parameters: { ...cue.parameters, color: { ...cue.parameters.color! } }
        });
        changed = true;
      } else {
        result.push(cue);
      }
      i = j;
    }
  }
  return { effects: result.sort((a, b) => a.startTime - b.startTime), changed };
}

/**
 * Rewrite the show for the chosen section plans and style. `base` is not mutated; returns a new, start-sorted list.
 * - Fast-class lights (`govee_lan` strips): per-note flash (`brightness: 100`, `transition: 0`) + resting colour cue.
 *   Pulses take precedence over competing base strip steps inside the same pulsed span (never two competing strip
 *   changes within the same pulse), while preserving white peak accents, dark rests, and build-up ramps.
 * - Slow-class LIFX lamps with `lifx.effect_pulse`: resting colour cue + 1 firmware `lifx.effect_pulse` call per ~4 bars.
 * - Slow-class lights without `lifx.effect_pulse`: discrete flashes capped at `>= SLOW_LIGHT_MIN_PULSE_SPACING` (1.5 s).
 */
function applyPlans(
  base: readonly Effect[],
  chosen: Chosen[],
  style: PulseStyle,
  lightRoleById: ReadonlyMap<string, LightCapability>,
  lightById: ReadonlyMap<string, Light>,
  beatLen: number,
  newId: () => string
): Effect[] {
  if (chosen.length === 0) return [...base];
  const byLight = new Map<string, Effect[]>();
  const untouched: Effect[] = [];
  const laneLights = new Set<string>();
  for (const { plan } of chosen) for (const id of plan.laneIds) laneLights.add(id);
  for (const effect of base) {
    if (!laneLights.has(effect.lightId)) {
      untouched.push(effect);
      continue;
    }
    const list = byLight.get(effect.lightId);
    if (list) list.push(effect);
    else byLight.set(effect.lightId, [effect]);
  }

  const windows = [...chosen].sort((a, b) => a.plan.section.startTime - b.plan.section.startTime);
  const holds = new Map<SectionPlan, number[]>();
  const slowTimesByPlan = new Map<SectionPlan, number[]>();
  const slowHoldsByPlan = new Map<SectionPlan, number[]>();
  const fastLaneByPlan = new Map<SectionPlan, string[]>();
  const slowFallbackLaneByPlan = new Map<SectionPlan, string[]>();
  const holdsFor = (ts: readonly number[]): number[] => ts.map((t, i) => clamp(round3(FLASH_GAP_SHARE * ((ts[i + 1] ?? t + 0.5) - t)), FLASH_MIN, FLASH_MAX));
  const slowHoldsFor = (ts: readonly number[]): number[] =>
    ts.map((t, i) => clamp(round3(FLASH_GAP_SHARE * ((ts[i + 1] ?? t + SLOW_LIGHT_MIN_PULSE_SPACING) - t)), FLASH_MIN, FLASH_MAX));
  for (const { plan, times } of windows) {
    holds.set(plan, holdsFor(times));
    const slowTimes = thinByMinGap(times, SLOW_LIGHT_MIN_PULSE_SPACING);
    slowTimesByPlan.set(plan, slowTimes);
    slowHoldsByPlan.set(plan, slowHoldsFor(slowTimes));
    fastLaneByPlan.set(plan, plan.laneIds.filter(id => {
      const light = lightById.get(id);
      return !!light && getLatencyClass(light) === 'fast';
    }));
    slowFallbackLaneByPlan.set(plan, plan.laneIds.filter(id => {
      const light = lightById.get(id);
      return !!light && getLatencyClass(light) === 'slow' && !supportsLifxPulse(light);
    }));
  }

  const chunkTarget = Math.max(LIFX_CHUNK_BARS * 4 * beatLen, LIFX_CHUNK_MIN_SECONDS);
  // Precompute a shared earliest pulse start per section for LIFX lamps so all LIFX lamps in a section
  // start their firmware lifx.effect_pulse chunks at the exact same timestamp and group into 1 HA call.
  const lifxSharedStartByPlan = new Map<SectionPlan, number>();
  for (const { plan } of windows) {
    let sharedStart = plan.section.startTime;
    for (const id of plan.laneIds) {
      const light = lightById.get(id);
      if (!light || getLatencyClass(light) === 'fast' || !supportsLifxPulse(light)) continue;
      const cues = (byLight.get(id) ?? [])
        .filter(cue => cue.startTime >= plan.section.startTime - EPS && cue.startTime < plan.limit - EPS)
        .sort((a, b) => a.startTime - b.startTime);
      if (cues.length === 0) continue;
      const openingWhite = cues.find(
        cue => isOpeningWhiteAccent(cue, plan.section, plan.tier, plan.limit, false)
      );
      const own = openingWhite ? Math.min(openingWhite.endTime, plan.limit) : Math.max(plan.section.startTime, cues[0].startTime);
      sharedStart = Math.max(sharedStart, own);
    }
    lifxSharedStartByPlan.set(plan, sharedStart);
  }
  const result: Effect[] = [...untouched];
  for (const [lightId, list] of byLight) {
    const cues = [...list].sort((a, b) => a.startTime - b.startTime);
    const light = lightById.get(lightId);
    const isFast = !!light && getLatencyClass(light) === 'fast';
    const useLifxPulse = !isFast && !!light && supportsLifxPulse(light);
    const isWhiteStrip = lightRoleById.get(lightId) === 'white_strip';

    // A window's end for THIS light: its plan limit, or the start of the light's next hardware-effect cue (a neighbour
    // section's scene or music mode that starts inside the window by the planner's edge slack), whichever is first. Plain
    // spans, rests and flashes end there, so a pulse never runs into a neighbour's scene and cancels it. A hardware cue
    // starts inside a window only for such a neighbour (a light running a scene or effect in the section is not a lane
    // unless its scene was swapped), so without scene sections the cap is the plan limit and nothing changes.
    const capOf = (plan: SectionPlan): number => {
      let cap = plan.limit;
      for (const cue of cues) {
        if (hasDeviceEffect(cue) && cue.startTime > plan.section.startTime + EPS && cue.startTime < cap - EPS) cap = cue.startTime;
      }
      return cap;
    };

    // Group cues by pulsed window; cues outside all pulsed windows pass through untouched. A hardware-effect cue is never
    // assigned to a window (so it is never split at the window limit, never duplicated and never turned into a span).
    const cuesByWindow = new Map<SectionPlan, Effect[]>();
    for (const cue of cues) {
      if (hasDeviceEffect(cue)) {
        result.push(cue);
        continue;
      }
      const win = windows.find(
        w => w.plan.laneIds.includes(lightId) && cue.startTime >= w.plan.section.startTime - EPS && cue.startTime < capOf(w.plan) - EPS
      );
      if (!win) {
        result.push(cue);
        continue;
      }
      const bucket = cuesByWindow.get(win.plan);
      if (bucket) bucket.push(cue);
      else cuesByWindow.set(win.plan, [cue]);
    }

    let lastSlowPulseStart = Number.NEGATIVE_INFINITY;
    for (const win of windows) {
      const winCues = cuesByWindow.get(win.plan);
      if (!winCues || winCues.length === 0) continue;
      const { plan } = win;
      // band routing: the light's own stream; without it every light follows the section's single stream
      const ownTimes = win.lightTimes?.get(lightId);
      const times = ownTimes ?? win.times;
      const rest = PULSE_REST_BRIGHTNESS[plan.tier];

      // Section's resting colour for this light: first plain colour cue that is not the opening peak white accent.
      const firstPlain = winCues.find(
        c => isPlainColorCue(c) && !!c.parameters.color && !isOpeningWhiteAccent(c, plan.section, plan.tier, plan.limit, isWhiteStrip)
      );
      const restingColor = firstPlain?.parameters.color;

      // Partition into preserved cues (opening white peak accents, dark rests, non-plain cues) and contiguous plain-colour spans.
      interface Span { start: number; end: number; cues: Effect[]; firstTransition?: number }
      const spans: Span[] = [];
      let currentSpan: Span | null = null;
      const lim = capOf(plan); // = plan.limit unless a neighbour's hardware cue starts inside the window (see capOf)
      for (const cue of winCues) {
        const color = cue.parameters.color;
        const hi = Math.min(cue.endTime, lim);
        // the part of a cue past the plan limit stays as its own cue (the ramp before a peak); past a neighbour's cue it is dropped
        if (cue.endTime > plan.limit + EPS && lim === plan.limit) {
          result.push({ ...cue, id: newId(), startTime: plan.limit, parameters: { ...cue.parameters } });
        }
        const eligible = !!color && isPlainColorCue(cue) && !isOpeningWhiteAccent(cue, plan.section, plan.tier, plan.limit, isWhiteStrip);
        if (!eligible) {
          currentSpan = null;
          result.push(cue.endTime > lim + EPS ? { ...cue, endTime: round3(hi) } : cue);
          continue;
        }
        const trimmed = cue.endTime > lim + EPS ? { ...cue, endTime: round3(hi) } : cue;
        if (currentSpan && trimmed.startTime <= currentSpan.end + 0.15) {
          currentSpan.end = Math.max(currentSpan.end, trimmed.endTime);
          currentSpan.cues.push(trimmed);
        } else {
          currentSpan = { start: trimmed.startTime, end: trimmed.endTime, cues: [trimmed], firstTransition: trimmed.parameters.transition };
          spans.push(currentSpan);
        }
      }

      // For LIFX lamps using firmware lifx.effect_pulse: pulse each plain-colour span between preserved cues
      // (opening white accents and dark-rest OnOff cues) so peak dark rests survive aligned with strips and
      // resting cues + lifx.effect_pulse chunks coalesce across LIFX lamps into grouped LIFX calls.
      if (useLifxPulse && restingColor) {
        const period = pulsePeriodFor(times, beatLen);
        for (let spanIdx = 0; spanIdx < spans.length; spanIdx++) {
          const span = spans[spanIdx];
          const spanStart = spanIdx === 0 ? Math.max(span.start, lifxSharedStartByPlan.get(plan) ?? span.start) : span.start;
          const spanEnd = span.end;
          const inRange = times.filter(
            t =>
              t >= spanStart + MIN_BASE_PIECE - EPS &&
              t < spanEnd - period + EPS &&
              t >= lastSlowPulseStart + SLOW_LIGHT_MIN_PULSE_SPACING - EPS
          );
          if (inRange.length === 0 || spanEnd - span.start < MIN_PULSED_CUE) {
            result.push(...span.cues);
            continue;
          }
          let reuseIds = span.cues.map(c => c.id);
          const take = () => (reuseIds.length > 0 ? reuseIds.shift()! : newId());
          const firstStart = inRange[0];
          result.push({
            id: take(),
            lightId,
            startTime: round3(span.start),
            endTime: round3(firstStart),
            type: EffectType.Color,
            parameters: {
              color: { ...restingColor },
              brightness: rest,
              pulseLock: true
            }
          });
          let cursor: number | undefined = firstStart;
          while (cursor !== undefined && cursor < spanEnd - period + EPS) {
            const remaining = spanEnd - cursor;
            const targetEnd = remaining <= chunkTarget + SLOW_LIGHT_MIN_PULSE_SPACING ? spanEnd : cursor + chunkTarget;
            const cycles = Math.max(1, Math.floor((targetEnd - cursor) / period + EPS));
            const chunkEnd = round3(Math.min(spanEnd, cursor + cycles * period));
            result.push({
              id: take(),
              lightId,
              startTime: round3(cursor),
              endTime: chunkEnd,
              type: EffectType.Color,
              parameters: {
                color: { ...restingColor },
                brightness: PULSE_FLASH_BRIGHTNESS,
                lifxEffect: 'pulse',
                lifxMode: 'ping',
                lifxPeriod: period,
                lifxCycles: cycles,
                pulseLock: true
              }
            });
            lastSlowPulseStart = cursor;
            cursor = inRange.find(t => t >= chunkEnd - EPS && t >= lastSlowPulseStart + SLOW_LIGHT_MIN_PULSE_SPACING - EPS);
          }
        }
        continue;
      }

      for (const span of spans) {
        if (span.end - span.start < MIN_PULSED_CUE) {
          result.push(...span.cues);
          continue;
        }
        const spanColor = restingColor ?? span.cues[0].parameters.color!;
        let reuseIds = span.cues.map(c => c.id);
        const take = () => (reuseIds.length > 0 ? reuseIds.shift()! : newId());

        const laneTimes = ownTimes
          ? (isFast ? ownTimes : thinByMinGap(ownTimes, SLOW_LIGHT_MIN_PULSE_SPACING))
          : isFast ? times : (slowTimesByPlan.get(plan) as number[]);
        const planHolds = ownTimes
          ? (isFast ? holdsFor(ownTimes) : slowHoldsFor(laneTimes))
          : isFast ? (holds.get(plan) as number[]) : (slowHoldsByPlan.get(plan) as number[]);
        const sectionGroup = isFast ? (fastLaneByPlan.get(plan) as string[]) : (slowFallbackLaneByPlan.get(plan) as string[]);
        // alternate / chase take turns only among lights that follow the same stream
        const laneGroup = ownTimes && plan.lightStream
          ? sectionGroup.filter(id => plan.lightStream?.get(id) === plan.lightStream?.get(lightId))
          : sectionGroup;
        const rank = laneGroup.indexOf(lightId);
        const mine: Array<{ t: number; hold: number }> = [];
        laneTimes.forEach((t, k) => {
          if (!flashes(style, rank, laneGroup.length, k)) return;
          if (t < span.start - EPS || t + planHolds[k] > span.end - MIN_TAIL_PIECE) return;
          if (!isFast && t < lastSlowPulseStart + SLOW_LIGHT_MIN_PULSE_SPACING - EPS) return;
          mine.push({ t, hold: planHolds[k] });
          if (!isFast) lastSlowPulseStart = t;
        });

        if (mine.length === 0) {
          result.push(...span.cues);
          continue;
        }

        // In peak sections, all strips share the bar's palette colour (A/B) on the downbeat; in calm/groove,
        // use the section's resting colour so all strips pulse cleanly together with no competing base steps.
        const colorAt = (t: number): RGB => {
          if (plan.tier === 'peak') {
            for (let i = span.cues.length - 1; i >= 0; i--) {
              if (span.cues[i].startTime <= t + EPS && span.cues[i].parameters.color) {
                return span.cues[i].parameters.color!;
              }
            }
          }
          return spanColor;
        };

        const piece = (start: number, end: number, color: RGB, brightness: number, transition: number | undefined, flash: boolean) => {
          const parameters: Effect['parameters'] = { color: { ...color }, brightness, pulseLock: true };
          if (transition !== undefined) parameters.transition = transition;
          if (flash) parameters.pulseFlash = true;
          result.push({ id: take(), lightId, startTime: round3(start), endTime: round3(end), type: EffectType.Color, parameters });
        };

        let cursor = span.start;
        let first = true;
        let lastColor = colorAt(mine[0].t);
        for (const flash of mine) {
          const flashColor = colorAt(flash.t);
          if (flash.t - cursor >= MIN_BASE_PIECE) {
            piece(
              cursor,
              flash.t,
              first ? flashColor : lastColor,
              rest,
              first ? span.firstTransition : Math.min(DECAY_SECONDS, round3((flash.t - cursor) * 0.5)),
              false
            );
          }
          piece(flash.t, flash.t + flash.hold, flashColor, PULSE_FLASH_BRIGHTNESS, 0, true);
          cursor = flash.t + flash.hold;
          lastColor = flashColor;
          first = false;
        }
        if (span.end - cursor >= (first ? MIN_BASE_PIECE : MIN_TAIL_PIECE)) {
          piece(cursor, span.end, lastColor, rest, first ? span.firstTransition : Math.min(DECAY_SECONDS, round3((span.end - cursor) * 0.5)), false);
        }
      }
    }
  }
  return result.sort((a, b) => a.startTime - b.startTime);
}

/** One strip whose scene cue(s) in one section were replaced by a plain colour cue. */
interface SceneSwap {
  planIndex: number;
  lightId: string;
  lightName: string;
  /** Scene cues replaced. */
  cues: number;
}

/**
 * Scene sections `pulse`: replace the scene cue of every strip that pulses in a chosen section by a plain colour cue
 * (`plainColorFromScene`: same id, colour and brightness, no scene; the start is clamped up to the section start (and
 * the end of the previous section's hardware cue), the end down to the section end (and the start of the next
 * section's hardware cue), so it never overlaps a neighbour's scene or music mode). Only a scene cue that belongs to
 * that section is replaced; every other cue, section and light is returned as it was. With no swap planned the input
 * list itself is returned, so `keep` (and a show with nothing to switch) is bit-identical to before this setting.
 */
function swapScenes(
  base: readonly Effect[],
  chosen: readonly Chosen[],
  lightById: ReadonlyMap<string, Light>
): { effects: readonly Effect[]; swaps: SceneSwap[] } {
  const planned = chosen.filter(entry => entry.plan.sceneSwap && entry.plan.laneIds.some(id => entry.plan.sceneSwap?.has(id)));
  if (planned.length === 0) return { effects: base, swaps: [] };
  const counts = new Map<string, SceneSwap>();
  const cuesByLight = new Map<string, Effect[]>();
  for (const effect of base) {
    const list = cuesByLight.get(effect.lightId);
    if (list) list.push(effect);
    else cuesByLight.set(effect.lightId, [effect]);
  }
  const effects = base.map(effect => {
    if (!isDroppableSceneCue(effect)) return effect;
    const entry = planned.find(
      e => e.plan.sceneSwap?.has(effect.lightId) && e.plan.laneIds.includes(effect.lightId) && cueBelongsToSection(effect, e.plan.section)
    );
    if (!entry) return effect;
    const plain = plainColorFromScene(effect, entry.plan.section, sceneNeighbours(cuesByLight.get(effect.lightId) ?? [], effect, entry.plan.section));
    if (!plain) return effect;
    const key = `${entry.plan.index}|${effect.lightId}`;
    const seen = counts.get(key);
    if (seen) seen.cues++;
    else counts.set(key, { planIndex: entry.plan.index, lightId: effect.lightId, lightName: lightById.get(effect.lightId)?.name ?? effect.lightId, cues: 1 });
    return plain;
  });
  return { effects: counts.size === 0 ? base : effects, swaps: [...counts.values()] };
}

const importanceOf = (tier: PulseTier, isChorus: boolean, confidence: number): number =>
  (tier === 'peak' ? 3000 : tier === 'groove' ? 2000 : 1000) + (isChorus ? 500 : 0) + Math.round(confidence * 100);

/**
 * Add pulse flashes to a planned show. See the file comment. With the settings disabled (or nothing to pulse) the
 * input effects are returned unchanged.
 */
export function applyPulseLock(input: PulseLockInput): PulseLockResult {
  const { settings } = input;
  const style = styleFor(input.variation);
  const ceiling = callCeilingFor(settings, input.duration, input.density ?? 'sparse');
  if (!settings.enabled) return { effects: input.effects, report: emptyReport(false, ceiling, style) };

  const infos = describePulseLights(input.lights);
  const participants = pulseParticipants(input.lights, settings);
  const participantIds = new Set(participants.map(l => l.id));
  const excluded = infos.filter(info => !info.eligible);
  const report = emptyReport(true, ceiling, style);
  report.participants = infos.filter(info => participantIds.has(info.lightId));
  report.excluded = excluded;
  const blocked = (reason: string): PulseLockResult => {
    report.blocked = reason;
    return { effects: input.effects, report };
  };

  const onsets = input.onsets ?? [];
  if (participants.length === 0) return blocked('no eligible light is in the pulse group (plugs and cloud-only lamps never pulse).');
  if (input.sections.length === 0 || input.timeline.length === 0) return blocked('the song has no sections to pulse in.');
  if (onsets.length === 0) return blocked('this analysis has no onsets, so there is no evidence of any note to pulse on. Analyze the song again.');

  const count =
    input.countCalls ?? ((effects: Effect[]) => estimateServiceCalls(effects, input.lights, input.duration, undefined, undefined, true));
  const countUngrouped = (effects: Effect[]) => estimateServiceCalls(effects, input.lights, input.duration);
  const roles = classifyLights(input.lights);
  const roleById = new Map(roles.map(r => [r.light.id, r.capability] as const));
  const orderById = new Map(roles.map(r => [r.light.id, r.order] as const));
  const ordered = [...participants].sort((a, b) => (orderById.get(a.id) ?? 0) - (orderById.get(b.id) ?? 0) || a.id.localeCompare(b.id));

  const tiers = pulseSectionTiers(input.sections, input.timeline);
  const beatLen = 60 / (input.bpm > 0 ? input.bpm : 120);
  const rampSeconds = Math.max(4 * beatLen, RAMP_MIN_SECONDS);
  const grid = beatGrid(input.timeline, input.bpm, input.duration);
  const effectsByLight = new Map<string, Effect[]>();
  for (const effect of input.effects) {
    const list = effectsByLight.get(effect.lightId);
    if (list) list.push(effect);
    else effectsByLight.set(effect.lightId, [effect]);
  }

  // Per-light band routing: null (the default, or nothing to route) keeps the single global-band pulse below.
  // Without per-band onset strengths every band is the broadband pulse: routing is bypassed (exactly as off, for every
  // variation) so it cannot split the lights into streams that are really the same stream.
  const hasBandData = onsetsHaveBandStrengths(onsets);
  const routingAsked = !!settings.bandRouting && settings.bandRouting !== 'off';
  const routes = hasBandData ? resolveBandRoutes(ordered, settings.bandRouting, input.allLights ?? input.lights) : null;
  if (routingAsked && !hasBandData) report.bandRoutingSkipped = 'this analysis has no per-band onsets, so every light follows the "Follow" band as without routing. Analyze the song again to get them.';
  if (routes) {
    report.bandRoutes = ordered
      .filter(light => routes.has(light.id))
      .map(light => ({ lightId: light.id, name: light.name, band: (routes.get(light.id) as BandRoute).band, source: (routes.get(light.id) as BandRoute).source }));
    report.bandExtractions = {};
    report.bandFallbacks = 0;
  }

  /** Lights with plain colour cues in the section; a light running a scene/effect cue here sits it out. */
  const overlappingCues = (light: Light, section: ShowSection): Effect[] =>
    (effectsByLight.get(light.id) ?? []).filter(e => e.startTime < section.endTime - EPS && e.endTime > section.startTime + EPS);
  /** Seconds of plain colour cue a light has in the section's modifiable range (a lane needs at least `MIN_PULSED_CUE`). */
  const plainSeconds = (light: Light, overlapping: readonly Effect[], section: ShowSection, tier: PulseTier, limit: number): number => {
    const isWhiteStrip = roleById.get(light.id) === 'white_strip';
    return overlapping
      .filter(
        e =>
          isPlainColorCue(e) &&
          e.startTime >= section.startTime - EPS &&
          e.startTime < limit - EPS &&
          !isOpeningWhiteAccent(e, section, tier, limit, isWhiteStrip)
      )
      .reduce((sum, e) => sum + Math.max(0, Math.min(e.endTime, limit) - e.startTime), 0);
  };
  /** A visual concept cue counts as playing the section only when it overlaps it by more than the cue times' own rounding (0.005 s). */
  const drivenByConcept = (overlapping: readonly Effect[], section: ShowSection): boolean =>
    overlapping.some(e => !!e.parameters.visualConcept && overlapSeconds(e, section) > CONCEPT_MIN_OVERLAP);
  const pickLanes = (section: ShowSection, tier: PulseTier, limit: number, candidates: readonly Light[]): { laneIds: string[]; sat: string[]; driven: string[]; swap?: ReadonlySet<string> } => {
    const laneIds: string[] = [];
    const sat: string[] = [];
    const driven: string[] = [];
    for (const light of candidates) {
      const overlapping = overlappingCues(light, section);
      // a visual concept (ADR-010) already plays this light here: never drive it twice
      if (drivenByConcept(overlapping, section)) {
        driven.push(light.name);
        continue;
      }
      if (overlapping.some(hasDeviceEffect)) {
        sat.push(light.name);
        continue;
      }
      if (plainSeconds(light, overlapping, section, tier, limit) >= MIN_PULSED_CUE - EPS) laneIds.push(light.id);
    }
    if (settings.sceneSections === 'pulse' && laneIds.length === 0 && sat.length > 0) {
      // Scene sections: the section is skipped ONLY because every pulse light runs a scene or device effect. A light whose
      // device effects here are all strip scenes belonging to this section may give the scene up for a plain colour cue.
      // A neighbouring section's cue that only brushes this section's edge is not "running a scene here".
      const swap = new Set<string>();
      for (const light of candidates) {
        const overlapping = overlappingCues(light, section);
        if (drivenByConcept(overlapping, section)) continue; // a visual concept plays this light here: its scene is not swapped for a pulse
        const deviceCues = overlapping.filter(cue => hasDeviceEffect(cue) && !cueBrushesSection(cue, section));
        if (deviceCues.length === 0 || !deviceCues.every(cue => isDroppableSceneCue(cue) && cueBelongsToSection(cue, section))) continue;
        const own = effectsByLight.get(light.id) ?? [];
        let unplain = false;
        const asPlain = overlapping.map(cue => {
          if (!(isDroppableSceneCue(cue) && cueBelongsToSection(cue, section))) return cue;
          const plain = plainColorFromScene(cue, section, sceneNeighbours(own, cue, section));
          if (!plain) unplain = true;
          return plain ?? cue;
        });
        if (unplain) continue;
        if (plainSeconds(light, asPlain, section, tier, limit) >= MIN_PULSED_CUE - EPS) swap.add(light.id);
      }
      if (swap.size > 0) {
        return {
          laneIds: candidates.filter(light => swap.has(light.id)).map(light => light.id),
          sat: candidates.filter(light => !swap.has(light.id) && overlappingCues(light, section).some(hasDeviceEffect)).map(light => light.name),
          driven,
          swap
        };
      }
    }
    return { laneIds, sat, driven };
  };

  // 1. per section: scope, pulse extraction, participating lights
  const plans: SectionPlan[] = [];

  /**
   * Band routing, one in-scope section: every light follows the pulse of its own band. The pulse of a band is extracted
   * at most once per section (cached, counted in `report.bandExtractions`). A light follows, in this order: a locked
   * pattern of its own band, of 'all', of the global band; else the first of those that is usable (a beat-grid pulse the
   * user allowed); else it sits the section out. Calm sections run at half rate, as without routing.
   */
  const planRoutedSection = (
    section: ShowSection,
    index: number,
    tier: PulseTier,
    isChorus: boolean,
    row: PulseSectionReport,
    routed: ReadonlyMap<string, BandRoute>
  ): void => {
    const limit = tiers[index + 1] === 'peak' && tier !== 'peak' ? Math.max(section.startTime, section.endTime - rampSeconds) : section.endTime;
    interface BandStream {
      band: PulseBand;
      result: PulseResult;
      usable: boolean;
      found: number[];
      times: number[];
    }
    const streams = new Map<PulseBand, BandStream>();
    const streamOf = (band: PulseBand): BandStream => {
      let stream = streams.get(band);
      if (!stream) {
        const result = extractPulse(onsets, section, grid, { bpm: input.bpm, band });
        const extractions = report.bandExtractions as Partial<Record<PulseBand, number>>;
        extractions[band] = (extractions[band] ?? 0) + 1;
        const usable = result.source === 'ostinato' || (result.source === 'beatgrid' && settings.allowBeatGrid);
        const found = usable ? result.times.filter(t => t >= section.startTime + START_MARGIN && t < limit - END_MARGIN) : [];
        stream = { band, result, usable, found, times: thin(found, tier === 'calm' ? 2 : 1) };
        streams.set(band, stream);
      }
      return stream;
    };
    // A routed light walks own band, then 'all', then the global band. A light with no route (manual mode, no override)
    // behaves exactly as without routing: the global band only, no 'all' fallback.
    const streamFor = (own: PulseBand, isRouted: boolean): BandStream | undefined => {
      const chain = isRouted ? [...new Set<PulseBand>([own, 'all', settings.band])] : [settings.band];
      for (const band of chain) {
        const stream = streamOf(band);
        if (stream.usable && stream.times.length > 0 && stream.result.source === 'ostinato') return stream;
      }
      for (const band of chain) {
        const stream = streamOf(band);
        if (stream.usable && stream.times.length > 0) return stream;
      }
      return undefined;
    };

    const own = new Map<string, PulseBand>();
    const followed = new Map<string, BandStream>();
    for (const light of ordered) {
      const band = routed.get(light.id)?.band ?? settings.band;
      own.set(light.id, band);
      const stream = streamFor(band, routed.has(light.id));
      if (stream) followed.set(light.id, stream);
    }
    if (followed.size === 0) {
      const base = streamOf(settings.band);
      row.source = base.result.source;
      row.confidence = base.result.confidence;
      const anyUsable = [...streams.values()].some(s => s.usable);
      row.reason = anyUsable
        ? 'The pulse pattern leaves no room before the section edge.'
        : base.result.source === 'beatgrid'
          ? `No reliable repeating pulse (${base.result.reason}); beat-grid pulses are off, so nothing flashes here.`
          : `No reliable pulse: ${base.result.reason}`;
      return;
    }

    const { laneIds, sat, driven, swap } = pickLanes(section, tier, limit, ordered.filter(light => followed.has(light.id)));
    row.lights = laneIds.length;
    if (laneIds.length === 0) {
      row.status = 'no_lights';
      row.reason = noLaneReason(sat, driven);
      return;
    }
    const lightTimes = new Map<string, number[]>();
    const lightStream = new Map<string, string>();
    const used: BandStream[] = [];
    for (const id of laneIds) {
      const stream = followed.get(id) as BandStream;
      lightTimes.set(id, stream.times);
      lightStream.set(id, stream.band);
      if (!used.includes(stream)) used.push(stream);
      if (routed.has(id) && stream.band !== own.get(id)) report.bandFallbacks = (report.bandFallbacks ?? 0) + 1;
    }
    const found = unionTimes(used.map(s => s.found));
    const times = unionTimes(used.map(s => s.times));
    row.pulsesFound = found.length;
    report.pulsesGated += found.length - times.length;
    const best = used.reduce((a, b) => (b.result.confidence > a.result.confidence ? b : a));
    row.source = best.result.source;
    row.confidence = best.result.confidence;
    const note = sat.length > 0 ? `${sat.join(', ')} sit out (scene or device effect).` : '';
    plans.push({
      index,
      section,
      tier,
      groupKey: section.groupId ?? -(index + 1),
      times,
      lightTimes,
      lightStream,
      limit,
      source: best.result.source,
      confidence: best.result.confidence,
      laneIds,
      ...(swap ? { sceneSwap: swap } : {}),
      important: importanceOf(tier, isChorus, best.result.confidence),
      reason: note
    });
    row.status = 'pulsed';
    row.reason = note;
  };
  input.sections.forEach((section, index) => {
    const tier = tiers[index];
    const isChorus = section.sectionType === 'chorus' || /chorus/i.test(section.label ?? '');
    const row: PulseSectionReport = {
      index,
      startTime: round3(section.startTime),
      endTime: round3(section.endTime),
      label: section.label || section.sectionType || `Section ${index + 1}`,
      tier,
      groupId: section.groupId ?? -(index + 1),
      status: 'no_pulse',
      source: 'none',
      confidence: 0,
      pulsesFound: 0,
      pulsesKept: 0,
      lights: 0,
      reason: ''
    };
    report.sections.push(row);

    const inScope = settings.scope === 'all' || (settings.scope === 'no_calm' && tier !== 'calm') || (settings.scope === 'peaks' && (tier === 'peak' || isChorus));
    if (!inScope) {
      row.status = 'not_in_scope';
      row.reason = 'Outside the chosen scope.';
      return;
    }

    if (routes) {
      planRoutedSection(section, index, tier, isChorus, row, routes);
      return;
    }

    const result = extractPulse(onsets, section, grid, { bpm: input.bpm, band: settings.band });
    row.source = result.source;
    row.confidence = result.confidence;
    const usable = result.source === 'ostinato' || (result.source === 'beatgrid' && settings.allowBeatGrid);
    if (!usable) {
      row.reason =
        result.source === 'beatgrid'
          ? `No reliable repeating pulse (${result.reason}); beat-grid pulses are off, so nothing flashes here.`
          : `No reliable pulse: ${result.reason}`;
      return;
    }

    const limit = tiers[index + 1] === 'peak' && tier !== 'peak' ? Math.max(section.startTime, section.endTime - rampSeconds) : section.endTime;
    const found = result.times.filter(t => t >= section.startTime + START_MARGIN && t < limit - END_MARGIN);
    row.pulsesFound = found.length;
    // calm sections pulse at half rate by design (not a budget drop)
    const times = thin(found, tier === 'calm' ? 2 : 1);
    report.pulsesGated += found.length - times.length;
    if (times.length === 0) {
      row.reason = 'The pulse pattern leaves no room before the section edge.';
      return;
    }

    const { laneIds, sat, driven, swap } = pickLanes(section, tier, limit, ordered);
    row.lights = laneIds.length;
    if (laneIds.length === 0) {
      row.status = 'no_lights';
      row.reason = noLaneReason(sat, driven);
      return;
    }
    plans.push({
      index,
      section,
      tier,
      groupKey: section.groupId ?? -(index + 1),
      times,
      limit,
      source: result.source,
      confidence: result.confidence,
      laneIds,
      ...(swap ? { sceneSwap: swap } : {}),
      important: importanceOf(tier, isChorus, result.confidence),
      reason: sat.length > 0 ? `${sat.join(', ')} sit out (scene or device effect).` : ''
    });
    row.status = 'pulsed';
    row.reason = sat.length > 0 ? `${sat.join(', ')} sit out (scene or device effect).` : '';
  });

  const planned = plans.reduce((sum, p) => sum + p.times.length, 0);
  report.pulsesFound = report.sections.reduce((sum, row) => sum + row.pulsesFound, 0);
  report.callsBaseGrouped = count(input.effects);
  report.callsBaseUngrouped = countUngrouped(input.effects);
  report.callsGrouped = report.callsBaseGrouped;
  report.callsUngrouped = report.callsBaseUngrouped;

  const finish = (
    effects: Effect[],
    chosen: Chosen[],
    swaps: readonly SceneSwap[] = [],
    reverted: ReadonlyMap<number, ReadonlySet<string>> = new Map()
  ): PulseLockResult => {
    const keptByIndex = new Map(chosen.map(c => [c.plan.index, c.times.length] as const));
    for (const plan of plans) {
      const row = report.sections[plan.index];
      const kept = keptByIndex.get(plan.index) ?? 0;
      row.pulsesKept = kept;
      const gone = reverted.get(plan.index);
      if (kept === 0 && row.status === 'pulsed' && gone && plan.laneIds.every(id => gone.has(id))) {
        // every strip that could have switched got no flash in its own cue: the section keeps its scenes and is skipped as before
        row.status = 'no_lights';
        row.lights = 0;
        row.reason = `Every pulse light runs a scene or device effect here (${plan.laneIds.map(id => lightById.get(id)?.name ?? id).join(', ')}). Its strip scenes were kept: no pulse fell inside the strip's own cue.`;
      } else if (kept === 0 && row.status === 'pulsed') {
        row.status = 'dropped_budget';
        row.reason = plan.tier === 'calm' && report.budgetSteps.includes('skipped calm sections')
          ? 'Calm section skipped first to stay under the call ceiling.'
          : `Dropped to stay under the ${ceiling}-call ceiling.`;
      }
    }
    // what was written: distinct flash times (or chosen pulses covered by lifx.effect_pulse when only LIFX lamps pulse)
    const lifxPulseEffects = effects.filter(e => e.parameters.pulseLock && e.parameters.lifxEffect === 'pulse');
    const discreteStarts = [...new Set(effects.filter(e => e.parameters.pulseFlash && !e.parameters.visualConcept).map(e => e.startTime))];
    const coveredByLifx =
      discreteStarts.length > 0 || lifxPulseEffects.length === 0
        ? []
        : [...new Set(chosen.flatMap(c => c.times).filter(t => lifxPulseEffects.some(e => t >= e.startTime - EPS && t <= e.endTime + EPS)))];
    const placedStarts = discreteStarts.length > 0 ? discreteStarts : coveredByLifx;
    for (const plan of plans) {
      if (!keptByIndex.has(plan.index)) continue;
      report.sections[plan.index].pulsesKept = placedStarts.filter(
        t => t >= plan.section.startTime - EPS && t < plan.section.endTime - EPS
      ).length;
    }
    report.pulsesKept = placedStarts.length;
    report.pulsesDropped = Math.max(0, planned - chosen.reduce((sum, c) => sum + c.times.length, 0));
    report.pulsesUnplaced = Math.max(0, chosen.reduce((sum, c) => sum + c.times.length, 0) - placedStarts.length);
    report.flashCues = effects.filter(e => e.parameters.pulseFlash && !e.parameters.visualConcept).length; // a visual concept's flashes are not Pulse Lock's
    report.lifxPulseCues = lifxPulseEffects.length;
    const activePulseLightIds = new Set(effects.filter(e => e.parameters.pulseLock).map(e => e.lightId));
    const slowParticipants = ordered.filter(l => getLatencyClass(l) === 'slow' && activePulseLightIds.has(l.id));
    report.hasSlowLightsInMainScript = slowParticipants.length > 0;
    report.slowCadenceLights = slowParticipants.filter(l => !supportsLifxPulse(l)).length;
    report.callsGrouped = effects === input.effects ? report.callsBaseGrouped : count(effects);
    report.callsUngrouped = effects === input.effects ? report.callsBaseUngrouped : countUngrouped(effects);
    if (settings.sceneSections === 'pulse') {
      const candidates = plans.filter(plan => plan.sceneSwap);
      const switched: PulseSceneSectionsReport['switched'] = [];
      for (const plan of candidates) {
        const mine = swaps.filter(swap => swap.planIndex === plan.index);
        if (mine.length === 0) {
          // the section's pulses were dropped by the call budget (or its lights left out, or no pulse fit): it keeps its scenes
          if (!reverted.has(plan.index)) report.sections[plan.index].reason += `${report.sections[plan.index].reason ? ' ' : ''}Its strip scenes were kept.`;
          continue;
        }
        const gone = reverted.get(plan.index);
        if (gone && gone.size > 0) {
          const row = report.sections[plan.index];
          row.lights = Math.max(0, row.lights - gone.size);
          row.reason += `${row.reason ? ' ' : ''}${[...gone].map(id => lightById.get(id)?.name ?? id).join(', ')} kept ${gone.size === 1 ? 'its scene' : 'their scenes'}: no pulse fell inside ${gone.size === 1 ? 'its' : 'their'} own cue.`;
        }
        const names = mine.map(swap => swap.lightName);
        switched.push({
          index: plan.index,
          label: report.sections[plan.index].label,
          startTime: report.sections[plan.index].startTime,
          endTime: report.sections[plan.index].endTime,
          lights: names,
          scenesDropped: mine.reduce((sum, swap) => sum + swap.cues, 0)
        });
        const row = report.sections[plan.index];
        row.reason = `${names.join(', ')} switched from ${mine.length === 1 ? 'a scene' : 'scenes'} to the section colour and pulse.${row.reason ? ` ${row.reason}` : ''}`;
      }
      report.sceneSections = { candidates: candidates.length, switched };
    }
    return { effects, report };
  };

  if (plans.length === 0) return finish(input.effects, []);

  // 2. the shared budget ladder (base + pulses share ONE ceiling), each step evaluated on the real grouped call count
  const scratch = () => {
    let n = 0;
    return () => `pulse_scratch_${n++}`;
  };
  const choose = (cfg: Config, subset: SectionPlan[]): Chosen[] =>
    subset
      .filter(plan => cfg.includeCalm || plan.tier !== 'calm')
      .map((plan): Chosen => {
        const divisor = cfg.divisor * (plan.tier === 'groove' ? cfg.grooveDivisor : 1);
        const laneIds = cfg.leaveOut.size === 0 ? plan.laneIds : plan.laneIds.filter(id => !cfg.leaveOut.has(id));
        const narrowed = laneIds === plan.laneIds ? plan : { ...plan, laneIds };
        if (plan.lightTimes) {
          // band routing: every light thins its own stream; the plan's times are the union of what was kept
          const lightTimes = new Map(laneIds.map(id => [id, thin(plan.lightTimes?.get(id) ?? [], divisor)] as const));
          return { plan: narrowed, times: unionTimes([...lightTimes.values()]), lightTimes };
        }
        return { plan: narrowed, times: thin(plan.times, divisor) };
      })
      .filter(entry => entry.plan.laneIds.length > 0)
      .filter(entry => entry.times.length > 0);
  const lightById = new Map(input.lights.map(l => [l.id, l] as const));
  const plansByIndex = new Map(plans.map(plan => [plan.index, plan] as const));
  let workingBase: readonly Effect[] = input.effects;
  const evaluate = (cfg: Config, subset: SectionPlan[], newId: () => string) => {
    let chosen = choose(cfg, subset);
    // Scene sections `pulse`: the scene cues of the strips that pulse in a chosen section become plain colour cues.
    // A section that the ladder drops keeps its scenes, so the budget is always counted on what is really written.
    let swapped = swapScenes(workingBase, chosen, lightById);
    let effects = applyPlans(swapped.effects, chosen, cfg.style, roleById, lightById, beatLen, newId);
    // A strip that would lose its scene but gets no flash (chase/alternate thinning, no pulse inside its own cue) keeps
    // the scene: take it out of the plan and plan again until every swapped strip really flashes (each round removes at
    // least one strip, so this ends).
    const reverted = new Map<number, Set<string>>();
    while (swapped.swaps.length > 0) {
      const dead = swapped.swaps.filter(
        swap => !effects.some(e => e.lightId === swap.lightId && isPulseFlashCue(e) && e.startTime >= (plansByIndex.get(swap.planIndex) as SectionPlan).section.startTime - EPS && e.startTime < (plansByIndex.get(swap.planIndex) as SectionPlan).section.endTime - EPS)
      );
      if (dead.length === 0) break;
      for (const swap of dead) {
        const set = reverted.get(swap.planIndex);
        if (set) set.add(swap.lightId);
        else reverted.set(swap.planIndex, new Set([swap.lightId]));
      }
      chosen = chosen
        .map(entry => {
          const gone = reverted.get(entry.plan.index);
          if (!gone || !entry.plan.sceneSwap) return entry;
          const laneIds = entry.plan.laneIds.filter(id => !gone.has(id));
          const sceneSwap = new Set([...entry.plan.sceneSwap].filter(id => !gone.has(id)));
          return { ...entry, plan: { ...entry.plan, laneIds, sceneSwap } };
        })
        .filter(entry => entry.plan.laneIds.length > 0);
      swapped = swapScenes(workingBase, chosen, lightById);
      effects = applyPlans(swapped.effects, chosen, cfg.style, roleById, lightById, beatLen, newId);
    }
    return { chosen, effects, swaps: swapped.swaps, reverted };
  };
  const fits = (cfg: Config, subset: SectionPlan[]) => count(evaluate(cfg, subset, scratch()).effects) <= ceiling;

  let cfg: Config = { style, includeCalm: true, grooveDivisor: 1, divisor: 1, leaveOut: new Set() };
  let subset = plans;
  let ok = fits(cfg, subset);
  // Lowest-priority base cues drop first: calm base waves, then groove brightness waves.
  if (!ok) {
    const calmTrimmed = dropCalmBaseWaves(workingBase, input.sections, tiers, lightById, rampSeconds);
    if (calmTrimmed.changed) {
      workingBase = calmTrimmed.effects;
      report.budgetSteps.push('simplified calm base waves');
      ok = fits(cfg, subset);
    }
  }
  if (!ok) {
    const grooveTrimmed = dropGrooveBrightnessWaves(workingBase, input.sections, tiers, lightById, rampSeconds);
    if (grooveTrimmed.changed) {
      workingBase = grooveTrimmed.effects;
      report.budgetSteps.push('simplified groove brightness waves');
      ok = fits(cfg, subset);
    }
  }
  if (!ok && count(workingBase as Effect[]) > ceiling) {
    report.baseOverBudget = true;
    report.budgetSteps = ['the show without pulses is already over the ceiling'];
    return finish(input.effects, []);
  }
  if (!ok && plans.some(p => p.tier === 'calm')) {
    cfg = { ...cfg, includeCalm: false };
    report.budgetSteps.push('skipped calm sections');
    ok = fits(cfg, subset);
  }
  if (!ok && cfg.style !== 'unison') {
    // back to unison only when that is really cheaper: with one colour group, unison is 2 grouped calls per pulse, while
    // chase (one light per pulse) is 2 calls however many colour groups there are
    const unison: Config = { ...cfg, style: 'unison' };
    const current = count(evaluate(cfg, subset, scratch()).effects);
    if (count(evaluate(unison, subset, scratch()).effects) < current) {
      cfg = unison;
      report.style = 'unison';
      report.budgetSteps.push('changed the alternating/chase style to unison');
      ok = fits(cfg, subset);
    }
  }
  const whiteStrips = new Set(ordered.filter(l => roleById.get(l.id) === 'white_strip').map(l => l.id));
  if (!ok && whiteStrips.size > 0 && plans.some(p => p.laneIds.some(id => whiteStrips.has(id)) && p.laneIds.some(id => !whiteStrips.has(id)))) {
    // a white strip flashes white while the others flash the section colour: a second colour group, so twice the calls
    cfg = { ...cfg, leaveOut: whiteStrips };
    report.budgetSteps.push('left white strips out of the pulse (their white flash is a second colour group, twice the calls)');
    ok = fits(cfg, subset);
  }
  if (!ok && plans.some(p => p.tier === 'groove')) {
    cfg = { ...cfg, grooveDivisor: 2 };
    report.budgetSteps.push('halved the pulse rate in groove sections');
    ok = fits(cfg, subset);
  }
  if (!ok) {
    // whole section groups, least important first: a repeated chorus is kept or dropped together
    const groups = new Map<number, SectionPlan[]>();
    for (const plan of plans) {
      if (!cfg.includeCalm && plan.tier === 'calm') continue;
      const list = groups.get(plan.groupKey);
      if (list) list.push(plan);
      else groups.set(plan.groupKey, [plan]);
    }
    const orderedGroups = [...groups.values()].sort(
      (a, b) => Math.max(...b.map(p => p.important)) - Math.max(...a.map(p => p.important)) || a[0].index - b[0].index
    );
    const topGroups = (k: number): SectionPlan[] => orderedGroups.slice(0, k).flat();
    let found = false;
    for (const divisor of RATE_DIVISORS) {
      const tryCfg = { ...cfg, divisor };
      // largest k that fits (binary search on the number of groups, then a linear check downwards for safety)
      let lo = 0;
      let hi = orderedGroups.length;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (fits(tryCfg, topGroups(mid))) lo = mid;
        else hi = mid - 1;
      }
      let k = lo;
      while (k > 0 && !fits(tryCfg, topGroups(k))) k--;
      if (k > 0) {
        cfg = tryCfg;
        subset = topGroups(k);
        if (divisor > 1) report.budgetSteps.push(`lowered the pulse rate to 1 in ${divisor} pulses`);
        if (k < orderedGroups.length) {
          const dropped = orderedGroups.length - k;
          report.budgetSteps.push(`dropped ${dropped} section group${dropped === 1 ? '' : 's'} (least important first)`);
        }
        found = true;
        break;
      }
    }
    if (!found) {
      report.budgetSteps.push('not even the most important section group fits, so no pulse was added');
      return finish(input.effects, []);
    }
  }

  const final = evaluate(cfg, subset, input.newId);
  return finish(final.effects, final.chosen, final.swaps, final.reverted);
}
