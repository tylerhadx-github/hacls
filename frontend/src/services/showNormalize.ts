/**
 * Pure validation of a saved or imported show (`normalizeShow`) and the library id helpers. No Vue, no browser
 * globals, so the checks run the very same code the designer uses when it loads a show.
 */
import type { AudioAnalysisResult, Effect, GlobalEffect, LifxEffectName, Light } from '../types/models'
import { LIFX_PULSE_MODES, SegmentPattern, EffectTheme } from '../types/models'
import { isFixtureMeshType, sanitizeUserAssets, type House3dAnchor } from './houseAnchors3d'
import { sanitizeChaseMarkers, type NoteChaseMarker } from './noteChase'
import { sanitizeTimingMarks, type TimingMark } from './timingImport'
import { sanitizeLyricWords, type LyricWord } from './lyricsImport'
import { sanitizeShowSections, type ShowSection } from './songStructure'
import { sanitizeLightPulseBand } from './pulseBandRouting'
import { isLegacyPulseLockSettings, sanitizePulseLockSettings, type PulseLockSettings } from './pulseLock'
import { sanitizeVisualConcept, type VisualConceptMode } from './visualConceptPass'
import { sanitizeGeneratedShowSnapshot, type GeneratedShowSnapshot } from './planShow'
import { sanitizeDirectorChoice, type DirectorChoice } from './showDirector'
import { sanitizeSceneFields } from './stripScenes'
import { sanitizeInShow } from './lightsInShow'

export interface SavedShow {
  id: string;
  name: string;
  updatedAt: string;
  audioFileName?: string;
  duration: number;
  bpm: number;
  analysisResult: AudioAnalysisResult;
  lights: Light[];
  effects: Effect[];
  globalEffects: GlobalEffect[];
  mqttTopic?: string;
  /** Legacy HA import stub marker (`legacy_stub`); optional on Designer-authored shows. */
  kind?: string;
  /** Opaque legacy HA entity refs from import; preserved when present. */
  legacy?: unknown;
  /** Props added with ➕ Add Asset in the 3D view, so lights placed on them load with the show. */
  userAssets?: House3dAnchor[];
  /** Note chase ranges (optional: shows saved before this field existed load without them). */
  chaseMarkers?: NoteChaseMarker[];
  /** Imported MIDI/label/seconds timing used by the note chase. */
  timingMarks?: TimingMark[];
  /** Imported word-timed lyrics for color-word cues (optional). */
  lyricWords?: LyricWord[];
  /** Song sections the user edited (optional: without it the detected sections are used). */
  showSections?: ShowSection[];
  /** Pulse Lock settings (optional: shows saved before Pulse Lock load with it off). */
  pulseLock?: PulseLockSettings;
  /** The visual concept (ADR-010). Stored only when not `off`: a show without it is byte-identical to one saved before concepts existed. */
  visualConcept?: Exclude<VisualConceptMode, 'off'>;
  /** The Show Director's pick (ADR-011). Stored only when the Director made the show: a show without it is byte-identical to one saved before the Director existed. */
  directorChoice?: DirectorChoice;
  /** Snapshot of settings + counts + timeline hash used for the last generation (optional, additive). */
  lastGenerated?: GeneratedShowSnapshot;
}

export const slug = (value: string): string =>
  value.toLowerCase().replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'show';

export const showIdFor = (nameOrFile: string): string => `show_${slug(nameOrFile)}`;

const isAnalysis = (value: unknown): value is AudioAnalysisResult => {
  if (!value || typeof value !== 'object') return false;
  const a = value as Partial<AudioAnalysisResult>;
  return typeof a.duration === 'number' && a.duration > 0 && typeof a.bpm === 'number' && Array.isArray(a.timeline);
};

type Params = Effect['parameters'];
type RGB = { r: number; g: number; b: number };

const finite = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

const toChannel = (value: unknown): number => {
  const n = finite(value);
  return n === undefined ? 255 : Math.max(0, Math.min(255, Math.round(n)));
};

const toColor = (value: unknown): RGB | undefined => {
  if (!value || typeof value !== 'object') return undefined;
  const c = value as Record<string, unknown>;
  return { r: toChannel(c.r), g: toChannel(c.g), b: toChannel(c.b) };
};

const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): T | undefined =>
  typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : undefined;

const shortText = (value: unknown): string | undefined =>
  typeof value === 'string' ? value.slice(0, 120) : undefined;

const NUMERIC_PARAMS = [
  'brightness', 'transition', 'lifxPeriod', 'lifxCycles', 'speed',
  'segmentSpeed', 'effectSpeed', 'pulseSpeed', 'pulseIntensity'
] as const;
const LIFX_EFFECTS: readonly LifxEffectName[] = ['pulse', 'colorloop', 'morph', 'flame'];
const SEGMENT_PATTERNS = Object.values(SegmentPattern);
const EFFECT_THEMES = Object.values(EffectTheme);

/** Documented bounds for numeric effect parameters (untrusted saved/imported shows). */
const clampParam = (key: (typeof NUMERIC_PARAMS)[number], n: number): number | undefined => {
  switch (key) {
    case 'brightness': return Math.max(0, Math.min(100, n));
    case 'transition': return Math.max(0, Math.min(60, n));
    case 'lifxPeriod': return n > 0 ? Math.max(0.05, Math.min(300, n)) : undefined;
    case 'lifxCycles': return n >= 1 ? Math.max(1, Math.min(10000, Math.round(n))) : undefined;
    case 'speed':
    case 'segmentSpeed':
    case 'effectSpeed':
    case 'pulseIntensity':
      return Math.max(0, Math.min(100, n));
    case 'pulseSpeed': return n > 0 ? Math.max(0.1, Math.min(20, n)) : undefined;
  }
};
const MAX_BEAT_BLINK_LIGHTS = 200;

/** Rebuild effect parameters from known, type-checked fields only (they end up in HA YAML). */
const sanitizeParameters = (value: unknown): Params => {
  const raw = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const p: Params = {};
  for (const key of NUMERIC_PARAMS) {
    const n = finite(raw[key]);
    if (n !== undefined) {
      const bounded = clampParam(key, n);
      if (bounded !== undefined) p[key] = bounded;
    }
  }
  const color = toColor(raw.color);
  if (color) p.color = color;
  if (Array.isArray(raw.segmentColors)) {
    p.segmentColors = raw.segmentColors.slice(0, 64).map(toColor).filter((c): c is RGB => !!c);
  }
  if (typeof raw.state === 'boolean') p.state = raw.state;
  if (typeof raw.beatBlinkEnabled === 'boolean') p.beatBlinkEnabled = raw.beatBlinkEnabled;
  if (raw.noteChase === true) p.noteChase = true;
  if (raw.colorWord === true) p.colorWord = true;
  if (raw.pulseLock === true) p.pulseLock = true;
  if (raw.pulseFlash === true) p.pulseFlash = true;
  if (raw.visualConcept === true) p.visualConcept = true; // kept, or a reloaded concept show would read as hand-edited and Pulse Lock would drive its lights
  if (raw.buildUp === true) p.buildUp = true; // kept, or a reloaded planned show would read as hand-edited (its hash includes it)
  p.segmentPattern = oneOf(raw.segmentPattern, SEGMENT_PATTERNS);
  p.effectTheme = oneOf(raw.effectTheme, EFFECT_THEMES);
  p.lifxEffect = oneOf(raw.lifxEffect, LIFX_EFFECTS);
  p.lifxMode = oneOf(raw.lifxMode, LIFX_PULSE_MODES);
  p.pulseType = oneOf(raw.pulseType, ['brightness', 'color'] as const);
  p.beatBlinkMode = oneOf(raw.beatBlinkMode, ['single', 'group', 'build'] as const);
  p.nativeEffectName = shortText(raw.nativeEffectName);
  p.goveeMusicMode = shortText(raw.goveeMusicMode);
  if (Array.isArray(raw.beatBlinkLights)) {
    p.beatBlinkLights = raw.beatBlinkLights
      .filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 120)
      .slice(0, MAX_BEAT_BLINK_LIGHTS);
  }
  for (const key of Object.keys(p) as Array<keyof Params>) {
    if (p[key] === undefined) delete p[key];
  }
  return p;
};

const sanitizeLight = (light: Light): Light => {
  // pulseBand: one of the four bands or dropped. inShow: only a boolean `false` survives; a show saved before the switch has none
  const next: Light = sanitizeLightPulseBand(sanitizeInShow(sanitizeSceneFields(light)));
  const count = finite(light.segmentCount);
  if (count === undefined) delete next.segmentCount;
  else next.segmentCount = Math.max(1, Math.min(48, Math.round(count)));
  if (typeof next.hasSegments !== 'boolean') delete next.hasSegments;
  if (next.fixtureMeshType !== undefined && !isFixtureMeshType(next.fixtureMeshType)) delete next.fixtureMeshType;
  return next;
};

const MAX_ONSETS = 20000;

/** Keep only well-formed analyzer onsets (they drive the note chase). Absent or invalid data becomes undefined. */
const sanitizeOnsets = (value: unknown, duration: number): AudioAnalysisResult['onsets'] => {
  if (!Array.isArray(value)) return undefined;
  const onsets: NonNullable<AudioAnalysisResult['onsets']> = [];
  for (const item of value.slice(0, MAX_ONSETS)) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const time = finite(o.time);
    if (time === undefined || time < 0 || time > duration + 1) continue;
    const onset: NonNullable<AudioAnalysisResult['onsets']>[number] = {
      time,
      strength: Math.max(0, Math.min(100, finite(o.strength) ?? 0)),
      pitchHz: Math.max(0, Math.min(20000, finite(o.pitchHz) ?? 0))
    };
    // how sure the pitch estimate is (the piano_keys concept gates on it; optional: older analyses have none)
    const pitchConfidence = finite(o.pitchConfidence);
    if (pitchConfidence !== undefined) onset.pitchConfidence = Math.max(0, Math.min(1, pitchConfidence));
    // the per-band strengths Pulse Lock reads (optional: older analyses have none)
    for (const key of ['bassStrength', 'midStrength', 'highStrength'] as const) {
      const band = finite(o[key]);
      if (band !== undefined) onset[key] = Math.max(0, Math.min(100, band));
    }
    onsets.push(onset);
  }
  return onsets;
};

/** Validate untrusted show data (imported files, older library entries). */
export const normalizeShow = (value: unknown): SavedShow => {
  if (!value || typeof value !== 'object') throw new Error('Not a light show file.');
  const raw = value as Partial<SavedShow>;
  if (!isAnalysis(raw.analysisResult)) throw new Error('The show has no usable audio analysis.');
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 200) : 'Imported Show';
  const lights = Array.isArray(raw.lights)
    ? raw.lights
        .filter((l): l is Light => !!l && typeof l === 'object' && typeof l.id === 'string' && typeof l.entityId === 'string' && typeof l.type === 'string')
        .map(sanitizeLight)
    : [];
  const effects = Array.isArray(raw.effects)
    ? raw.effects
        .filter((e): e is Effect =>
          !!e && typeof e === 'object' && typeof e.id === 'string' && typeof e.lightId === 'string' &&
          Number.isFinite(e.startTime) && Number.isFinite(e.endTime) && typeof e.type === 'string' &&
          !!e.parameters && typeof e.parameters === 'object')
        .map(e => ({ ...e, parameters: sanitizeParameters(e.parameters) }))
    : [];
  const globalEffects = Array.isArray(raw.globalEffects)
    ? raw.globalEffects.filter((g): g is GlobalEffect =>
        !!g && typeof g === 'object' && typeof g.id === 'string' && typeof g.startTime === 'number' &&
        typeof g.endTime === 'number' && !!g.spatialParameters)
    : [];
  const userAssets = sanitizeUserAssets(raw.userAssets);
  const analysisResult: AudioAnalysisResult = { ...raw.analysisResult };
  if (analysisResult.onsets !== undefined) {
    analysisResult.onsets = sanitizeOnsets(analysisResult.onsets, analysisResult.duration);
    if (analysisResult.onsets === undefined) delete analysisResult.onsets;
  }
  const chaseMarkers = sanitizeChaseMarkers(raw.chaseMarkers, analysisResult.duration);
  const timingMarks = sanitizeTimingMarks(raw.timingMarks);
  const lyricWords = sanitizeLyricWords(raw.lyricWords, analysisResult.duration);
  const showSections = sanitizeShowSections(raw.showSections, analysisResult.duration);
  const pulseLock = raw.pulseLock === undefined ? undefined : sanitizePulseLockSettings(raw.pulseLock);
  const lastGenerated = raw.lastGenerated === undefined ? undefined : sanitizeGeneratedShowSnapshot(raw.lastGenerated);
  const visualConcept = sanitizeVisualConcept(raw.visualConcept);
  const directorChoice = sanitizeDirectorChoice(raw.directorChoice);
  const kind = typeof raw.kind === 'string' && raw.kind.trim() ? raw.kind.trim().slice(0, 64) : undefined;
  const legacy = raw.legacy !== undefined ? raw.legacy : undefined;
  return {
    id: typeof raw.id === 'string' && /^[a-z0-9_]+$/.test(raw.id) ? raw.id : showIdFor(raw.audioFileName || name),
    name,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
    audioFileName: typeof raw.audioFileName === 'string' ? raw.audioFileName : undefined,
    duration: raw.analysisResult.duration,
    bpm: raw.analysisResult.bpm,
    analysisResult,
    lights,
    effects,
    globalEffects,
    mqttTopic: typeof raw.mqttTopic === 'string' ? raw.mqttTopic : undefined,
    ...(kind ? { kind } : {}),
    ...(legacy !== undefined ? { legacy } : {}),
    userAssets: userAssets.length > 0 ? userAssets : undefined,
    chaseMarkers: chaseMarkers.length > 0 ? chaseMarkers : undefined,
    timingMarks: timingMarks.length > 0 ? timingMarks : undefined,
    lyricWords: lyricWords.length > 0 ? lyricWords : undefined,
    showSections: showSections.length > 0 ? showSections : undefined,
    pulseLock: pulseLock && !isLegacyPulseLockSettings(pulseLock) ? pulseLock : undefined,
    ...(visualConcept === 'piano_keys' ? { visualConcept } : {}),
    ...(directorChoice ? { directorChoice } : {}),
    lastGenerated
  };
};
