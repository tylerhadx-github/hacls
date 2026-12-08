/**
 * Show Director (ADR-011, Slices 1 and 2): one click picks a whole show for the loaded song and the house's lights, and says why.
 *
 * It does NOT make cues itself. It builds at most `MAX_DIRECTOR_CANDIDATES` full Step 3 configurations, plans each with the existing
 * planner (`planShowDetailed`, unchanged), measures each with the existing evaluators (`scoreShowSync`, `estimateCallsByTransport` +
 * `evaluateCallEstimateWarning`, `scorePianoKeys`, all unchanged), throws out any that break a hard rule, and ranks the rest with
 * a documented weighted objective for the chosen intent (Calmer / Balanced / Wild). `Try another` walks the ranked runners-up.
 *
 * Local, pure and deterministic: no Vue, no stores, no network (no fetch, no LLM, no paid service), no `Math.random`, no clock. Wall time is
 * never used to prune a candidate, so a slow phone and a fast desktop pick the same show. The same song, sections, lights and scene
 * allowlists give the same pool, ranking and explanation. Ties break by (score, calls, theme rank, canonical key).
 *
 * HARD RULES (a candidate that breaks any one is out, whatever its score):
 *  1. no transport goes over its call ceiling in the score's sliding window (LAN 20 per second, cloud 10 per minute per device, relay 2 per second);
 *  2. the exported-script call check (`evaluateCallEstimateWarning`) does not warn (cloud per sliding minute, relay budget, local budget);
 *  3. `pulseLock.sceneSections` is never `pulse` (not verified on real strips, docs/delivery/pulse-lock.md);
 *  4. `piano_keys` only when the rig can play it (2+ fast local colour lights), the analysis has pitch confidence, the concept wrote notes,
 *     every section it played used enough of its strips, and the headline pitch order reaches the floor for the strip count;
 *  5. if everything is out, the plainest safe show (sparse, no flashes, no concept, no scenes) is used and the explanation says so.
 *
 * HONESTY: every number here is the SCHEDULED show scored against the analyzer's notes (`showSyncScore.ts` explains its limits). Nothing
 * was watched on real lights.
 */
import type { AudioAnalysisResult, Light, TransportType } from '../types/models';
import { COLOR_THEMES, getTransportType } from '../types/models';
import {
  compareByCodePoint,
  computeTimelineHash,
  isPaletteLockedShow,
  normalizePlanSettings,
  planSettingsFor,
  planShowDetailed,
  routeForTheme,
  shouldGroupCalls,
  songKeyFor,
  type PlanSettingsSnapshot
} from './planShow';
import { cuesInShow, showLights } from './lightsInShow';
import {
  DEFAULT_PULSE_LOCK_SETTINGS,
  LEGACY_PULSE_LOCK_SETTINGS,
  describePulseLights,
  pulseParticipants,
  pulseSectionTiers,
  sanitizePulseLockSettings,
  type PulseLockSettings,
  type PulseTier
} from './pulseLock';
import { extractPulse, type PulseBand, type PulseResult } from './pulseExtractor';
import { onsetsHaveBandStrengths, resolveBandRoutes } from './pulseBandRouting';
import { beatGrid, type ShowSection } from './songStructure';
import { previewShowPlanSummary } from './showComposer';
import { formatMomentsSummary, suggestMoments } from './momentLibrary';
import { buildSongPlan } from './songPlan';
import { beatTimesFromTimeline, scoreShowSync, type SyncScoreResult } from './showSyncScore';
import { estimateCallsByTransport, evaluateCallEstimateWarning } from './showCallEstimate';
import { analysisSignature, lightsSignature } from './showSyncPanel';
import { pianoKeysRigStatus, type PianoKeysRigStatus } from './visualConceptPass';
import { isConfidentPitch, pianoKeysRoles, pitchSectionStatus } from './visualConceptPianoKeys';
import { scorePianoKeys, type PianoKeysMetrics } from './visualConceptMetrics';
import type { EffectDensity } from './effectDensity';

// ---------------------------------------------------------------------------------------------------------------
// public types

export type DirectorIntent = 'calmer' | 'balanced' | 'wild';
export const DIRECTOR_INTENTS: readonly DirectorIntent[] = ['calmer', 'balanced', 'wild'];
export const DIRECTOR_INTENT_LABELS: Record<DirectorIntent, string> = { calmer: 'Calmer', balanced: 'Balanced', wild: 'Wild' };

/** Plain language only: nothing here may name an internal term (the checks reject a list of them). */
export interface DirectorExplanation {
  /** Palette and lead effect, e.g. "Purple and gold (Advent) with Piano Keys on your strips" (at most 120 characters). */
  headline: string;
  /** What the song sounds like (at most 240). */
  songRead: string;
  /** What each kind of light in this house was given to do (at most 240). */
  rigRead: string;
  /** What the show does through quiet and loud parts, and how safe it is for the lights (at most 240). */
  choiceSummary: string;
  /** One sentence per song section (Song Plan), at most 320. */
  showPlanSummary?: string;
  /** One honest caveat (at most 240); absent when there is none. */
  watchout?: string;
}

/** Saved inside a show as the flat optional key `SavedShow.directorChoice` (omitted when the Director was not used). */
export interface DirectorChoice {
  version: 1;
  intent: DirectorIntent;
  /** 0 = top recommendation; 1.. = `Try another` runners-up. */
  rankIndex: number;
  candidateCount: number;
  /** The settings the Director applied (a normal plan-settings snapshot), compared with the Step 3 controls to detect "Customised". */
  pickedSettings: PlanSettingsSnapshot;
  /** Present and true once the user changed a setting or hand-edited the timeline after the pick. */
  customised?: true;
  explanation: DirectorExplanation;
}

export interface DirectorInput {
  analysis: Pick<AudioAnalysisResult, 'duration' | 'bpm' | 'timeline'> & { onsets?: AudioAnalysisResult['onsets'] };
  /** The sections the planner will use (`timelineStore.getShowSections`). */
  sections: readonly ShowSection[];
  /** The whole rig in the order the planner will receive it. */
  lights: readonly Light[];
  /** This browser's allowed strip scenes per theme (`timelineStore.sceneAllowlists`); a candidate uses its theme's list as is. */
  sceneAllowlists?: Readonly<Record<string, readonly string[]>>;
  canvasSize?: { width: number; height: number };
}

export type TempoBand = 'slow_hymn' | 'mid_carol' | 'upbeat_energetic';

export interface SongProfile {
  duration: number;
  bpm: number;
  hasOnsets: boolean;
  tempoBand: TempoBand;
  onsetRate: number;
  meanEnergy: number;
  calmShare: number;
  grooveShare: number;
  peakShare: number;
  sectionContrast: number;
  hasBandOnsets: boolean;
  percussiveBassScore: number;
  highSparkleScore: number;
  midMelodyScore: number;
  hasPitchConfidence: boolean;
  /** The analysis has pitches but no confidence for them (made before confidence existed): Piano Keys needs a new analysis. */
  needsReanalysis: boolean;
  pitchedSectionShare: number;
  pitchedSeconds: number;
  lockedSectionShare: number;
  /** Beats per bar of the repeating pattern most of the song locks to (3 or 4); 0 when nothing locks. */
  dominantMeter: number;
  bandDiversityScore: number;
  isSparseAmbient: boolean;
}

export interface RigProfile {
  inShowCount: number;
  pianoKeys: PianoKeysRigStatus;
  eligiblePulseCount: number;
  fastLocalCount: number;
  slowLocalCount: number;
  cloudCount: number;
  relayCount: number;
  distinctAutoBands: number;
  stripsWithScenesCount: number;
}

/** The Step 3 settings of one candidate (every field a Step 3 control holds). */
export interface DirectorSettings {
  themeName: string;
  density: EffectDensity;
  premade: boolean;
  variation: number;
  allowDeviceEffects: boolean;
  sceneAllowlist: string[];
  pulseLock: PulseLockSettings;
  visualConcept: 'off' | 'piano_keys';
}

export interface DirectorConceptResult {
  ok: boolean;
  notes: number;
  stripCount: number;
  rho: number | null;
  coverageMean: number | null;
  coverageTarget: number;
  cuedShare: number | null;
  /** The floor the headline pitch order had to reach for this strip count. */
  rhoFloor: number;
}

export interface DirectorCandidateResult {
  slot: string;
  settings: DirectorSettings;
  /** Canonical text of the settings: the last tie-break and the de-duplication key. */
  key: string;
  effectCount: number;
  /** FNV-1a hash of the planned cues (ids ignored): equal hashes are equal shows. */
  timelineHash: string;
  calls: number;
  localCalls: number;
  localCeiling: number;
  reactivity: number;
  hitRate: number;
  hitBaseline: number;
  hitLiftNorm: number;
  precisionLiftNorm: number;
  onsetsScored: number;
  darkGapShare: number;
  burstCv: number;
  huesMax: number;
  lanPeakRatio: number;
  pulsesKept: number;
  bandFallbackShare: number;
  concept: DirectorConceptResult | null;
  feasible: boolean;
  /** Why it is out (empty when feasible), in short technical words for the checks and the console, never shown as the explanation. */
  rejectedBy: string[];
}

export interface DirectorPool {
  key: string;
  songKey: string;
  song: SongProfile;
  rig: RigProfile;
  candidates: DirectorCandidateResult[];
  /** True when every candidate was out and `candidates` holds only the plain safe show. */
  usedFallback: boolean;
  /** Song Plan inputs retained so explanations can print one sentence per section. */
  planAnalysis: DirectorInput['analysis'];
  planSections: readonly ShowSection[];
}

export interface DirectorRankedEntry {
  candidate: DirectorCandidateResult;
  score: number;
}

export interface DirectorPick {
  intent: DirectorIntent;
  rankIndex: number;
  /** How many choices `Try another` cycles through (1..5). */
  candidateCount: number;
  candidate: DirectorCandidateResult;
  /** The score of the pick for this intent, 0..100 plus the intent guard (see `scoreDirectorCandidate`). */
  score: number;
  explanation: DirectorExplanation;
  usedFallback: boolean;
}

// ---------------------------------------------------------------------------------------------------------------
// constants (the documented rules; the mutation script changes each one and the checks must notice)

export const MAX_DIRECTOR_CANDIDATES = 9;
/** `Try another` cycles through at most this many ranked choices. */
export const MAX_DIRECTOR_CHOICES = 5;
const DIVERSITY_WINDOW_POINTS = 8;
/** Scores this close to the best remaining one are a tie, decided by palette fit (see `orderEntries`). */
const SCORE_TIE_BAND = 1;
const POOL_CACHE_SIZE = 4;
const SCORE_SEED = 1;
const SCORE_SHUFFLES = 100;
/** Piano Keys floor for the headline pitch order: ADR-010 target on 3+ strips; a 2-strip rig has a two-register ceiling (rho at most 0.866). */
export const PIANO_RHO_FLOOR_MANY = 0.7;
export const PIANO_RHO_FLOOR_TWO = 0.55;
const MELODIC_SECTION_SHARE = 0.12;
const MELODIC_SECONDS = 10;
const C9_PITCHED_SHARE = 0.35;
const PERCUSSIVE_BASS_SCORE = 0.42;
const BRIGHT_SPARKLE_SCORE = 0.3;
const LOCKED_TRIPLE_SHARE = 0.55;
const BEAT_GRID_FALLBACK_SHARE = 0.25;
const STRONG_ONSET = 25;
const BASS_ONSET = 55;

export const DIRECTOR_THEME_ORDER = ['Christmas Tree', 'Advent', 'Winter Wonderland', 'Candy Cane', 'Warm White'] as const;
type DirectorThemeName = (typeof DIRECTOR_THEME_ORDER)[number];

/** Plain names for the palettes the Director may pick (the explanation never prints a raw theme id alone). */
const THEME_PLAIN: Record<DirectorThemeName, string> = {
  'Christmas Tree': 'Classic red and green (Christmas Tree)',
  Advent: 'Purple and gold (Advent)',
  'Winter Wonderland': 'Icy white and blue (Winter Wonderland)',
  'Candy Cane': 'Red and white (Candy Cane)',
  'Warm White': 'Soft warm white'
};

type IntentWeights = { syncQuality: number; pacingFit: number; phraseContrast: number; callHeadroom: number; conceptFit: number; paletteDiscipline: number; themeAffinity: number };
export const DIRECTOR_WEIGHTS: Record<DirectorIntent, IntentWeights> = {
  calmer: { syncQuality: 0.18, pacingFit: 0.26, phraseContrast: 0.14, callHeadroom: 0.2, conceptFit: 0.06, paletteDiscipline: 0.08, themeAffinity: 0.08 },
  balanced: { syncQuality: 0.3, pacingFit: 0.18, phraseContrast: 0.12, callHeadroom: 0.1, conceptFit: 0.14, paletteDiscipline: 0.08, themeAffinity: 0.08 },
  wild: { syncQuality: 0.34, pacingFit: 0.2, phraseContrast: 0.12, callHeadroom: 0.04, conceptFit: 0.14, paletteDiscipline: 0.06, themeAffinity: 0.1 }
};

// ---------------------------------------------------------------------------------------------------------------
// small helpers

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const round = (v: number, digits = 4): number => Math.round(v * 10 ** digits) / 10 ** digits;
const mean = (a: readonly number[]): number => (a.length > 0 ? a.reduce((s, v) => s + v, 0) / a.length : 0);
const sorted = (a: readonly number[]): number[] => [...a].sort((x, y) => x - y);
const quantile = (s: readonly number[], q: number): number => (s.length === 0 ? 0 : s[Math.min(s.length - 1, Math.max(0, Math.round(q * (s.length - 1))))]);
const plural = (n: number, word: string, many = `${word}s`): string => `${n} ${n === 1 ? word : many}`;
const finiteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

// ---------------------------------------------------------------------------------------------------------------
// song profile

const BANDS_TO_CHECK: readonly PulseBand[] = ['bass', 'mid', 'high'];

/**
 * What the song is like, from the analysis and the planner's sections only (never a file or show name, so a rename or reload gives the
 * same profile). Cheap: a few extractor runs per section, no planning.
 */
export function extractSongProfile(analysis: DirectorInput['analysis'], sections: readonly ShowSection[]): SongProfile {
  const duration = Math.max(0, analysis.duration);
  const onsets = analysis.onsets ?? [];
  const timeline = analysis.timeline ?? [];
  const hasOnsets = onsets.length > 0;
  const onsetRate = duration > 0 ? onsets.length / duration : 0;
  const frameEnergy = timeline.map(p => (p.bass + p.mid + p.high) / 3);
  const meanEnergy = mean(frameEnergy);

  const secs = sections.filter(s => s.endTime > s.startTime);
  const tiers: PulseTier[] = pulseSectionTiers(secs, timeline);
  const lengths = secs.map(s => s.endTime - s.startTime);
  const total = lengths.reduce((a, b) => a + b, 0) || 1;
  const shareOf = (tier: PulseTier): number => lengths.reduce((sum, len, i) => sum + (tiers[i] === tier ? len : 0), 0) / total;
  const calmShare = shareOf('calm');
  const grooveShare = shareOf('groove');
  const peakShare = shareOf('peak');

  // contrast: how far apart the quiet and loud sections are, relative to the loud ones
  const sectionEnergy = secs.map(s => mean(timeline.filter(p => p.time >= s.startTime && p.time < s.endTime).map(p => (p.bass + p.mid + p.high) / 3)));
  const sortedEnergy = sorted(sectionEnergy);
  const p90 = quantile(sortedEnergy, 0.9);
  const sectionContrast = sectionEnergy.length >= 2 ? clamp01((p90 - quantile(sortedEnergy, 0.1)) / Math.max(1, p90)) : 0;

  // bass / sparkle / melody character: from the per-band onset strengths when the analysis has them, else from the broadband frames
  const hasBandOnsets = onsetsHaveBandStrengths(onsets);
  const frameSum = timeline.reduce((s, p) => s + p.bass + p.mid + p.high, 0);
  const frameShare = (band: 'bass' | 'mid' | 'high'): number => (frameSum > 0 ? timeline.reduce((s, p) => s + p[band], 0) / frameSum : 0);
  let percussiveBassScore = frameShare('bass');
  let highSparkleScore = frameShare('high');
  let midMelodyScore = frameShare('mid');
  if (hasBandOnsets) {
    const banded = onsets.filter(o => finiteNum(o.bassStrength) && finiteNum(o.midStrength) && finiteNum(o.highStrength));
    const strong = banded.filter(o => o.strength >= STRONG_ONSET);
    const pool = strong.length > 0 ? strong : banded;
    const frac = (pick: (o: (typeof banded)[number]) => boolean, from: typeof banded): number => (from.length > 0 ? from.filter(pick).length / from.length : 0);
    const bassShare = frac(o => (o.bassStrength as number) >= BASS_ONSET && (o.bassStrength as number) >= (o.midStrength as number), pool);
    percussiveBassScore = 0.7 * bassShare + 0.3 * frameShare('bass');
    highSparkleScore = frac(o => (o.highStrength as number) > Math.max(o.bassStrength as number, o.midStrength as number), banded);
    midMelodyScore = frac(o => (o.midStrength as number) > Math.max(o.bassStrength as number, o.highStrength as number), banded);
  }

  // pitch: does a usable, confident melody exist, and for how long (the same section rule the planner and the sync panel use)
  const hasPitchConfidence = onsets.some(o => finiteNum(o.pitchConfidence));
  const hasPitches = onsets.some(o => finiteNum(o.pitchHz) && o.pitchHz > 0);
  const needsReanalysis = hasPitches && !hasPitchConfidence;
  let pitchedSeconds = 0;
  if (hasPitchConfidence) {
    for (const s of secs) {
      const notes = onsets.filter(o => o.time >= s.startTime && o.time < s.endTime).map(o => ({ confident: isConfidentPitch(o), pitchHz: o.pitchHz }));
      if (pitchSectionStatus(notes).pitched) pitchedSeconds += s.endTime - s.startTime;
    }
  }
  const pitchedSectionShare = pitchedSeconds / total;

  // repeating pulses: how much of the song locks to a pattern, in what bar, and whether the bands lock to different ones
  const beats = beatGrid([...timeline], analysis.bpm, duration);
  const extract = (s: ShowSection, band: PulseBand): PulseResult => extractPulse(onsets, s, beats, { bpm: analysis.bpm, band });
  let lockedSeconds = 0;
  const meterSeconds = new Map<number, number>();
  const pulseText = (r: PulseResult): string => r.times.map(t => Math.round(t * 1000)).join(',');
  let diverseSeconds = 0;
  let loudSeconds = 0;
  secs.forEach((s, i) => {
    const len = lengths[i];
    const all = hasOnsets ? extract(s, 'all') : null;
    if (all && all.source === 'ostinato') {
      lockedSeconds += len;
      const beatsPerBar = all.grid?.beatsPerBar ?? 0;
      if (beatsPerBar > 0) meterSeconds.set(beatsPerBar, (meterSeconds.get(beatsPerBar) ?? 0) + len);
    }
    if (hasBandOnsets && tiers[i] !== 'calm') {
      loudSeconds += len;
      const locked = BANDS_TO_CHECK.map(band => extract(s, band)).filter(r => r.source === 'ostinato');
      if (new Set(locked.map(pulseText)).size >= 2) diverseSeconds += len;
    }
  });
  let dominantMeter = 0;
  let bestMeterSeconds = 0;
  for (const [meter, seconds] of [...meterSeconds].sort((a, b) => a[0] - b[0])) {
    if (seconds > bestMeterSeconds) {
      bestMeterSeconds = seconds;
      dominantMeter = meter;
    }
  }

  const bpm = analysis.bpm;
  const tempoBand: TempoBand =
    bpm >= 132 || (onsetRate >= 3.8 && peakShare >= 0.3) ? 'upbeat_energetic' : bpm < 92 || (meanEnergy < 28 && onsetRate < 1.6) ? 'slow_hymn' : 'mid_carol';
  const isSparseAmbient = (hasOnsets && onsetRate < 1.5) || (calmShare >= 0.55 && peakShare <= 0.15);

  return {
    duration,
    bpm,
    hasOnsets,
    tempoBand,
    onsetRate: round(onsetRate),
    meanEnergy: round(meanEnergy),
    calmShare: round(calmShare),
    grooveShare: round(grooveShare),
    peakShare: round(peakShare),
    sectionContrast: round(sectionContrast),
    hasBandOnsets,
    percussiveBassScore: round(percussiveBassScore),
    highSparkleScore: round(highSparkleScore),
    midMelodyScore: round(midMelodyScore),
    hasPitchConfidence,
    needsReanalysis,
    pitchedSectionShare: round(pitchedSectionShare),
    pitchedSeconds: round(pitchedSeconds, 1),
    lockedSectionShare: round(lockedSeconds / total),
    dominantMeter,
    bandDiversityScore: round(loudSeconds > 0 ? diverseSeconds / loudSeconds : 0),
    isSparseAmbient
  };
}

export const isPercussiveBass = (s: SongProfile): boolean => s.percussiveBassScore >= PERCUSSIVE_BASS_SCORE;
export const isBrightSparkle = (s: SongProfile): boolean => s.highSparkleScore >= BRIGHT_SPARKLE_SCORE;
export const isMelodicPitched = (s: SongProfile): boolean => s.hasPitchConfidence && (s.pitchedSectionShare >= MELODIC_SECTION_SHARE || s.pitchedSeconds >= MELODIC_SECONDS);
export const isTripleOrOstinato = (s: SongProfile): boolean => s.dominantMeter === 3 || s.lockedSectionShare >= LOCKED_TRIPLE_SHARE;

// ---------------------------------------------------------------------------------------------------------------
// rig profile

/** What the house's lights can do, from the lights alone (type, transport, in-show, placement). */
export function extractRigProfile(lights: readonly Light[]): RigProfile {
  const inShow = showLights(lights);
  const count = (transport: TransportType): number => inShow.filter(l => getTransportType(l) === transport && l.type !== 'geenio_socket').length;
  const eligible = describePulseLights(lights as Light[]).filter(x => x.eligible).length;
  const pianoKeys = pianoKeysRigStatus(lights);
  const participants = pulseParticipants(inShow, DEFAULT_PULSE_LOCK_SETTINGS);
  const routes = resolveBandRoutes(participants, 'auto', lights);
  const distinctAutoBands = routes ? new Set([...routes.values()].map(r => r.band)).size : 0;
  const strips = inShow.filter(l => l.type === 'govee_strip');
  return {
    inShowCount: inShow.length,
    pianoKeys,
    eligiblePulseCount: eligible,
    fastLocalCount: pianoKeys.stage.length,
    slowLocalCount: inShow.filter(l => getTransportType(l) === 'local_lan' && l.type === 'lifx_bulb').length,
    cloudCount: count('cloud_iot'),
    relayCount: inShow.filter(l => getTransportType(l) === 'relay_switch' || l.type === 'geenio_socket').length,
    distinctAutoBands,
    stripsWithScenesCount: strips.filter(l => (l.sceneEffects?.length ?? 0) > 0 || (l.supportedEffects?.length ?? 0) > 0).length
  };
}

// ---------------------------------------------------------------------------------------------------------------
// themes

export interface ThemeScore {
  name: DirectorThemeName;
  score: number;
}

/**
 * The five palette-locked planned themes scored 0..1 for this song and intent (best first; ties by the fixed canonical order).
 * Beat Blink, Dynamic and All Off are never offered: they are not planned shows (Beat Blink and Dynamic also use `Math.random`).
 */
export function rankThemesForSong(song: SongProfile, intent: DirectorIntent): ThemeScore[] {
  const triple = isTripleOrOstinato(song);
  const melodic = isMelodicPitched(song);
  const sparkle = isBrightSparkle(song);
  const bass = isPercussiveBass(song);
  const raw: Record<DirectorThemeName, number> = {
    Advent: 0.45 + (triple ? 0.28 : 0) + (melodic ? 0.2 : 0) + (song.sectionContrast >= 0.25 ? 0.12 : 0),
    'Winter Wonderland': 0.42 + (sparkle ? 0.3 : 0) + (melodic ? 0.15 : 0) + (song.isSparseAmbient ? 0.13 : 0),
    'Christmas Tree': 0.52 + (song.tempoBand === 'mid_carol' ? 0.22 : 0) + (!song.isSparseAmbient && !sparkle ? 0.14 : 0),
    'Candy Cane': 0.4 + (bass ? 0.3 : 0) + (song.tempoBand === 'upbeat_energetic' ? 0.2 : 0) + (intent === 'wild' ? 0.1 : 0),
    'Warm White':
      0.25 + (song.isSparseAmbient && song.tempoBand === 'slow_hymn' ? 0.55 : 0) + (intent === 'calmer' ? 0.2 : 0) - (intent === 'wild' || song.tempoBand === 'upbeat_energetic' ? 0.35 : 0)
  };
  return DIRECTOR_THEME_ORDER.map((name, order) => ({ name, score: clamp01(raw[name]), order }))
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .map(({ name, score }) => ({ name, score: round(score) }));
}

/** The band the pulses follow: the bass for a drum groove, the highs for sparkle, the mids for a melody, otherwise everything. */
export function primaryPulseBand(song: SongProfile): PulseBand {
  if (!song.hasBandOnsets) return 'all';
  if (isPercussiveBass(song)) return 'bass';
  if (isBrightSparkle(song) && song.highSparkleScore >= 0.38) return 'high';
  if (isMelodicPitched(song) && song.midMelodyScore >= 0.4) return 'mid';
  return 'all';
}

// ---------------------------------------------------------------------------------------------------------------
// candidate pool

const settingsKey = (s: DirectorSettings): string =>
  [s.themeName, s.density, s.variation, s.premade ? 1 : 0, s.allowDeviceEffects ? 1 : 0, s.visualConcept, JSON.stringify(s.pulseLock), s.sceneAllowlist.join('~')].join('|');

interface PulseChoice {
  enabled: boolean;
  scope: PulseLockSettings['scope'];
  band: PulseBand;
  bandRouting?: 'auto';
  highCeiling: boolean;
  allowBeatGrid: boolean;
}

/** Pulse Lock settings for a candidate. `sceneSections` is never set (so it is `keep`), and a disabled one is the plain legacy "off". */
const pulseLockFor = (choice: PulseChoice): PulseLockSettings =>
  choice.enabled
    ? sanitizePulseLockSettings({
        enabled: true,
        lightIds: [],
        scope: choice.scope,
        band: choice.band,
        ...(choice.bandRouting ? { bandRouting: choice.bandRouting } : {}),
        highCeiling: choice.highCeiling,
        allowBeatGrid: choice.allowBeatGrid
      })
    : { ...LEGACY_PULSE_LOCK_SETTINGS };

interface SlotConfig {
  slot: string;
  theme: DirectorThemeName;
  density: EffectDensity;
  variation: number;
  concept: 'off' | 'piano_keys';
  pulse: PulseChoice;
}

/**
 * Up to nine whole-show configurations tailored to the song and the rig (the ADR-011 slot table). Duplicates collapse before planning.
 * Every one is palette-locked (device effects off), keeps the user's allowed scenes for its theme, and never turns scene pulsing on.
 */
export function buildDirectorCandidates(song: SongProfile, rig: RigProfile, sceneAllowlists: DirectorInput['sceneAllowlists'] = {}): Array<{ slot: string; settings: DirectorSettings }> {
  const balanced = rankThemesForSong(song, 'balanced').map(t => t.name);
  const [t1, t2, t3] = balanced;
  const tCalm = rankThemesForSong(song, 'calmer')[0].name;
  const tWild = rankThemesForSong(song, 'wild')[0].name;
  const eligible = rig.eligiblePulseCount > 0;
  const band = primaryPulseBand(song);
  const autoRoutes = song.hasBandOnsets && rig.distinctAutoBands >= 2;
  const melodic = rig.pianoKeys.ok && isMelodicPitched(song);
  const off = (extra: Partial<PulseChoice> = {}): PulseChoice => ({ enabled: false, scope: 'peaks', band: 'all', highCeiling: false, allowBeatGrid: false, ...extra });
  const slots: SlotConfig[] = [];

  if (!eligible) {
    // no light can pulse (cloud bulbs and plugs only): four palette and look variations, no flashes, no concept
    slots.push(
      { slot: 'C1', theme: t1, density: 'sparse', variation: 1, concept: 'off', pulse: off() },
      { slot: 'C2', theme: t2, density: 'normal', variation: 2, concept: 'off', pulse: off() },
      { slot: 'C3', theme: t3, density: 'normal', variation: 1, concept: 'off', pulse: off() },
      { slot: 'C8', theme: tWild, density: 'dense', variation: 3, concept: 'off', pulse: off() }
    );
  } else {
    const on = (scope: PulseLockSettings['scope'], b: PulseBand, extra: Partial<PulseChoice> = {}): PulseChoice => ({
      enabled: true,
      scope,
      band: b,
      highCeiling: false,
      allowBeatGrid: false,
      ...extra
    });
    const routing = autoRoutes ? ({ bandRouting: 'auto' } as const) : {};
    slots.push({ slot: 'C1', theme: tCalm, density: 'sparse', variation: 1, concept: 'off', pulse: song.isSparseAmbient ? off() : on('peaks', 'all') });
    slots.push({ slot: 'C2', theme: t2, density: 'sparse', variation: 2, concept: 'off', pulse: on('peaks', band) });
    slots.push({ slot: 'C3', theme: t1, density: song.isSparseAmbient ? 'sparse' : 'normal', variation: 1, concept: 'off', pulse: on('no_calm', band, { allowBeatGrid: song.lockedSectionShare < BEAT_GRID_FALLBACK_SHARE }) });
    if (autoRoutes) slots.push({ slot: 'C4', theme: t1, density: 'normal', variation: 2, concept: 'off', pulse: on('no_calm', band, { bandRouting: 'auto' }) });
    if (melodic) {
      slots.push({ slot: 'C5', theme: t1, density: 'sparse', variation: 1, concept: 'piano_keys', pulse: on('peaks', 'all') });
      slots.push({ slot: 'C6', theme: t2, density: 'normal', variation: 2, concept: 'piano_keys', pulse: on('no_calm', 'all', { highCeiling: true }) });
    }
    slots.push({ slot: 'C7', theme: t2, density: 'normal', variation: 1, concept: 'off', pulse: on('peaks', band, routing) });
    slots.push({ slot: 'C8', theme: tWild, density: 'dense', variation: 3, concept: 'off', pulse: on('all', band, { ...routing, highCeiling: true, allowBeatGrid: song.lockedSectionShare < BEAT_GRID_FALLBACK_SHARE }) });
    slots.push({
      slot: 'C9',
      theme: t3,
      density: 'dense',
      variation: 2,
      concept: rig.pianoKeys.ok && song.hasPitchConfidence && song.pitchedSectionShare >= C9_PITCHED_SHARE ? 'piano_keys' : 'off',
      pulse: on('all', 'all', { highCeiling: true })
    });
  }

  const seen = new Set<string>();
  const out: Array<{ slot: string; settings: DirectorSettings }> = [];
  for (const s of slots) {
    const settings: DirectorSettings = {
      themeName: s.theme,
      density: s.density,
      premade: true,
      variation: s.variation,
      allowDeviceEffects: false,
      sceneAllowlist: [...(sceneAllowlists?.[s.theme] ?? [])],
      pulseLock: pulseLockFor(s.pulse),
      visualConcept: s.concept
    };
    const key = settingsKey(settings);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ slot: s.slot, settings });
    if (out.length >= MAX_DIRECTOR_CANDIDATES) break;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// evaluation of one candidate (the existing planner and the existing evaluators, unchanged)

interface EvalContext {
  input: DirectorInput;
  song: SongProfile;
  rig: RigProfile;
  beats: number[];
  scoreOnsets: Array<{ time: number; strength: number }>;
  stageIds: string[];
}

const themeOf = (name: string) => COLOR_THEMES.find(t => t.name === name);

function measurePiano(ctx: EvalContext, effects: ReturnType<typeof planShowDetailed>['effects']): PianoKeysMetrics | null {
  const stage = ctx.stageIds;
  if (stage.length < 2) return null;
  const flashes = effects.filter(c => c.parameters.visualConcept && c.parameters.pulseFlash);
  if (flashes.length === 0) return null;
  const onsets = ctx.input.analysis.onsets ?? [];
  // the same sections and modes the sync panel's Piano keys row reads
  const played = ctx.input.sections.filter(s => flashes.some(f => f.startTime >= s.startTime - 1e-6 && f.startTime < s.endTime));
  const modeOf = (s: { startTime: number; endTime: number }): 'pitch' | 'tilt' =>
    pitchSectionStatus(onsets.filter(o => o.time >= s.startTime && o.time < s.endTime).map(o => ({ confident: isConfidentPitch(o), pitchHz: o.pitchHz }))).pitched ? 'pitch' : 'tilt';
  return scorePianoKeys({
    onsets,
    effects,
    stageLightIds: stage,
    sections: played.map(s => ({ startTime: s.startTime, endTime: s.endTime, label: s.label ?? s.sectionType, mode: modeOf(s) }))
  });
}

function evaluateCandidate(ctx: EvalContext, slot: string, settings: DirectorSettings): DirectorCandidateResult {
  const { input, song, rig } = ctx;
  const theme = themeOf(settings.themeName);
  const lights = input.lights as Light[];
  const duration = input.analysis.duration;
  let counter = 0;
  const planned = planShowDetailed({
    lights,
    timeline: [...input.analysis.timeline],
    sections: [...input.sections],
    bpm: input.analysis.bpm,
    duration,
    theme: theme ?? { name: settings.themeName, colors: [] },
    density: settings.density,
    premade: settings.premade,
    variation: settings.variation,
    allowDeviceEffects: settings.allowDeviceEffects,
    sceneAllowlist: settings.sceneAllowlist,
    pulseLock: settings.pulseLock,
    visualConcept: settings.visualConcept,
    onsets: input.analysis.onsets,
    newId: () => `dir_${++counter}`
  });
  const cues = cuesInShow(planned.effects, lights);
  const sync: SyncScoreResult = scoreShowSync({
    cues,
    lights,
    onsets: ctx.scoreOnsets,
    beats: ctx.beats,
    duration,
    sections: input.sections,
    options: { seed: SCORE_SEED, baselineShuffles: SCORE_SHUFFLES }
  });

  // calls as the exporter will write them (the store's rule: two-lane for pulses, concepts and palette-locked shows, grouped then)
  const themeLike = theme ?? { name: settings.themeName, colors: [] };
  const paletteLocked = isPaletteLockedShow(themeLike, settings.allowDeviceEffects);
  const twoLane = settings.pulseLock.enabled || settings.visualConcept !== 'off' || paletteLocked;
  const groupCalls = twoLane || shouldGroupCalls({ theme: themeLike, effects: cues });
  const breakdown = estimateCallsByTransport(cues, lights, duration, [], input.canvasSize, { groupCalls, twoLane });
  const callWarning = evaluateCallEstimateWarning({
    breakdown,
    lights,
    duration,
    density: settings.density,
    paletteLocked,
    highCeiling: settings.pulseLock.highCeiling,
    pulseLockEnabled: routeForTheme(themeLike) === 'planned' && (settings.pulseLock.enabled || settings.visualConcept !== 'off'),
    premade: settings.premade
  });

  let concept: DirectorConceptResult | null = null;
  if (settings.visualConcept === 'piano_keys') {
    const metrics = measurePiano(ctx, cues);
    const floor = ctx.stageIds.length >= 3 ? PIANO_RHO_FLOOR_MANY : PIANO_RHO_FLOOR_TWO;
    concept = {
      ok: !!planned.concept?.ok && (planned.concept?.notes ?? 0) > 0 && !!metrics,
      notes: planned.concept?.notes ?? 0,
      stripCount: ctx.stageIds.length,
      rho: metrics?.rhoHeadline ?? null,
      coverageMean: metrics?.coverage.mean ?? null,
      coverageTarget: metrics?.coverage.target ?? 1,
      cuedShare: metrics?.cuedShare ?? null,
      rhoFloor: floor
    };
  }

  const rejectedBy: string[] = [];
  if (sync.transports.some(t => t.over)) rejectedBy.push('transport_ceiling');
  if (callWarning.warn) rejectedBy.push('call_warning');
  if ((settings.pulseLock as { sceneSections?: string }).sceneSections === 'pulse') rejectedBy.push('scene_pulse');
  if (settings.visualConcept === 'piano_keys') {
    if (!rig.pianoKeys.ok) rejectedBy.push('piano_rig');
    if (!song.hasPitchConfidence) rejectedBy.push('piano_no_confidence');
    if (!concept || !concept.ok) rejectedBy.push('piano_not_ok');
    else {
      if (concept.coverageMean === null || concept.coverageMean < concept.coverageTarget - 1e-9) rejectedBy.push('piano_coverage');
      if (concept.rho === null || concept.rho < concept.rhoFloor) rejectedBy.push('piano_order');
    }
  }

  const lan = sync.transports.filter(t => t.transport === 'local_lan');
  const lanPeakRatio = lan.length > 0 ? Math.max(...lan.map(t => t.peakPerLightPerSec / Math.max(1e-9, t.ceilingPerLightPerSec))) : 0;
  const routed = planned.pulse?.bandRoutes?.length ?? 0;
  const pulsedSections = planned.pulse?.sections.filter(s => s.status === 'pulsed').length ?? 0;
  return {
    slot,
    settings,
    key: settingsKey(settings),
    effectCount: cues.length,
    timelineHash: computeTimelineHash(planned.effects, []),
    calls: breakdown.total,
    localCalls: breakdown.localFast + breakdown.localSlow,
    localCeiling: callWarning.limits.local,
    reactivity: sync.reactivity,
    hitRate: round(sync.hit.rate),
    hitBaseline: round(sync.hit.baseline),
    hitLiftNorm: round(sync.components.hitLiftNorm),
    precisionLiftNorm: round(sync.components.precisionLiftNorm),
    onsetsScored: sync.counts.onsetsScored,
    darkGapShare: round(sync.gaps.darkGapShare),
    burstCv: round(sync.burstiness.cv),
    huesMax: sync.hues.max,
    lanPeakRatio: round(lanPeakRatio),
    pulsesKept: planned.pulse?.pulsesKept ?? 0,
    bandFallbackShare: round(routed > 0 && pulsedSections > 0 ? Math.min(1, (planned.pulse?.bandFallbacks ?? 0) / (routed * pulsedSections)) : 0),
    concept,
    feasible: rejectedBy.length === 0,
    rejectedBy
  };
}

// ---------------------------------------------------------------------------------------------------------------
// the pool (cached) and its async runner

const poolCache = new Map<string, DirectorPool>();

export function clearDirectorPoolCache(): void {
  poolCache.clear();
}

/** The cache key: the song, the sections, the lights (placement too, for the strip order), the analysis and the allowed scenes. */
export function directorPoolKey(input: DirectorInput): string {
  const sections = input.sections.map(s => `${s.startTime}-${s.endTime}-${s.label ?? s.sectionType}-${s.groupId ?? ''}`).join(';');
  const lists = Object.keys(input.sceneAllowlists ?? {})
    .sort(compareByCodePoint)
    .map(k => `${k}:${[...(input.sceneAllowlists?.[k] ?? [])].join('~')}`)
    .join(';');
  return [songKeyFor(input.analysis), sections, lightsSignature(input.lights, true), analysisSignature(input.analysis), lists].join('#');
}

function prepare(input: DirectorInput): { ctx: EvalContext; configs: Array<{ slot: string; settings: DirectorSettings }> } {
  const song = extractSongProfile(input.analysis, input.sections);
  const rig = extractRigProfile(input.lights);
  const ctx: EvalContext = {
    input,
    song,
    rig,
    beats: beatTimesFromTimeline(input.analysis.timeline),
    scoreOnsets: (input.analysis.onsets ?? []).map(o => ({ time: o.time, strength: o.strength })),
    stageIds: pianoKeysRoles(input.lights as Light[], input.lights as Light[]).stage.map(s => s.lightId)
  };
  return { ctx, configs: buildDirectorCandidates(song, rig, input.sceneAllowlists) };
}

/** The plainest safe show: the theme the song likes best, sparse, no flashes, no concept, no scenes. */
function fallbackSettings(song: SongProfile): DirectorSettings {
  return {
    themeName: rankThemesForSong(song, 'balanced')[0].name,
    density: 'sparse',
    premade: true,
    variation: 1,
    allowDeviceEffects: false,
    sceneAllowlist: [],
    pulseLock: { ...LEGACY_PULSE_LOCK_SETTINGS },
    visualConcept: 'off'
  };
}

function finish(key: string, ctx: EvalContext, results: DirectorCandidateResult[]): DirectorPool {
  const feasible = results.filter(r => r.feasible);
  let candidates = results;
  let usedFallback = false;
  if (feasible.length === 0) {
    usedFallback = true;
    candidates = [evaluateCandidate(ctx, 'safe', fallbackSettings(ctx.song))];
  }
  return {
    key,
    songKey: songKeyFor(ctx.input.analysis),
    song: ctx.song,
    rig: ctx.rig,
    candidates,
    usedFallback,
    planAnalysis: ctx.input.analysis,
    planSections: ctx.input.sections
  };
}

const remember = (pool: DirectorPool): DirectorPool => {
  poolCache.delete(pool.key);
  poolCache.set(pool.key, pool);
  while (poolCache.size > POOL_CACHE_SIZE) poolCache.delete(poolCache.keys().next().value as string);
  return pool;
};
const recall = (key: string): DirectorPool | undefined => {
  const hit = poolCache.get(key);
  if (hit) {
    poolCache.delete(key);
    poolCache.set(key, hit);
  }
  return hit;
};

/** Plan and measure every candidate (synchronously). Pure; the cache only skips repeated work for an identical input. */
export function evaluateDirectorPool(input: DirectorInput, options: { useCache?: boolean } = {}): DirectorPool {
  const key = directorPoolKey(input);
  if (options.useCache !== false) {
    const hit = recall(key);
    if (hit) return hit;
  }
  const { ctx, configs } = prepare(input);
  const pool = finish(key, ctx, configs.map(c => evaluateCandidate(ctx, c.slot, c.settings)));
  return options.useCache === false ? pool : remember(pool);
}

const yieldToBrowser = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

/**
 * The same pool, one candidate per tick so the page stays responsive (the work is identical, so is the result). `isCancelled` is
 * polled between candidates (a newer run or a new song): a cancelled run returns null and caches nothing.
 */
export async function evaluateDirectorPoolAsync(
  input: DirectorInput,
  hooks: { onProgress?: (done: number, total: number) => void; isCancelled?: () => boolean } = {}
): Promise<DirectorPool | null> {
  const key = directorPoolKey(input);
  const hit = recall(key);
  if (hit) {
    hooks.onProgress?.(hit.candidates.length, hit.candidates.length);
    return hit;
  }
  await yieldToBrowser(); // lets the "Making your show" state paint before the first (heaviest) step
  if (hooks.isCancelled?.()) return null;
  const { ctx, configs } = prepare(input);
  const results: DirectorCandidateResult[] = [];
  hooks.onProgress?.(0, configs.length);
  for (const config of configs) {
    results.push(evaluateCandidate(ctx, config.slot, config.settings));
    hooks.onProgress?.(results.length, configs.length);
    await yieldToBrowser();
    if (hooks.isCancelled?.()) return null;
  }
  return remember(finish(key, ctx, results));
}

// ---------------------------------------------------------------------------------------------------------------
// the objective and the ranking

const tent = (g: number, flatLo: number, flatHi: number, floorAtZero: number, zeroAt: number): number => {
  if (g >= flatLo && g <= flatHi) return 1;
  if (g < flatLo) return floorAtZero + (1 - floorAtZero) * (flatLo > 0 ? g / flatLo : 1);
  return clamp01(1 - (g - flatHi) / Math.max(1e-9, zeroAt - flatHi));
};

/** Pacing: a target share of "dead air" (no light changes) that suits the intent. */
export function pacingFit(intent: DirectorIntent, darkGapShare: number): number {
  if (intent === 'calmer') return clamp01(tent(darkGapShare, 0.2, 0.5, 0, 0.8));
  if (intent === 'balanced') return clamp01(tent(darkGapShare, 0.1, 0.32, 0.4, 0.62));
  return clamp01(tent(darkGapShare, 0.05, 0.2, 0.5, 0.5));
}

/** Anti-metronome: clusters and holds score higher than an even pace. */
export function phraseContrast(cv: number): number {
  if (cv < 0.5) return 0.2 * (cv / 0.5);
  if (cv <= 1.8) return 0.2 + 0.8 * Math.min(1, (cv - 0.5) / 0.5);
  return Math.max(0.5, 1 - (cv - 1.8) * 0.4);
}

export interface DirectorSubScores {
  syncQuality: number;
  pacingFit: number;
  phraseContrast: number;
  callHeadroom: number;
  conceptFit: number;
  paletteDiscipline: number;
  themeAffinity: number;
}

export function directorSubScores(candidate: DirectorCandidateResult, pool: Pick<DirectorPool, 'song' | 'rig'>, intent: DirectorIntent): DirectorSubScores {
  const { song, rig } = pool;
  const s = candidate.settings;
  const neutral = candidate.onsetsScored === 0 || rig.eligiblePulseCount === 0;
  const syncQuality = neutral ? 0.5 : 0.65 * candidate.hitLiftNorm + 0.35 * candidate.precisionLiftNorm;
  const u = candidate.localCalls / Math.max(1, candidate.localCeiling);
  const p = candidate.lanPeakRatio;
  const callHeadroom = clamp01(
    intent === 'calmer' ? 1 - 0.75 * u - 0.25 * p : intent === 'balanced' ? 1 - (0.5 * Math.max(0, u - 0.55)) / 0.45 - 0.3 * p : 1 - (0.25 * Math.max(0, u - 0.85)) / 0.15 - 0.25 * p
  );
  let conceptFit = 0;
  if (s.visualConcept === 'piano_keys' && candidate.concept && candidate.concept.rho !== null) {
    const raw = (0.45 * (candidate.concept.rho - 0.5)) / 0.45 + 0.3 * (candidate.concept.coverageMean ?? 0) + 0.25 * (candidate.concept.cuedShare ?? 0);
    conceptFit = clamp01(raw) * (0.5 + 0.5 * Math.min(1, song.pitchedSectionShare / 0.35));
  } else if (s.pulseLock.bandRouting === 'auto' && rig.distinctAutoBands >= 2 && song.hasBandOnsets && candidate.bandFallbackShare < 0.7) {
    conceptFit = 0.55 * Math.max(0.35, song.bandDiversityScore);
  }
  const hues = candidate.huesMax;
  const calmSingle = hues === 1 && song.isSparseAmbient && intent === 'calmer';
  const paletteDiscipline = (hues >= 2 && hues <= 3) || calmSingle ? 1 : hues === 1 ? 0.85 : hues === 4 ? 0.7 : hues > 4 ? 0.25 : 0.85;
  const themeAffinity = rankThemesForSong(song, intent).find(t => t.name === s.themeName)?.score ?? 0;
  return { syncQuality, pacingFit: pacingFit(intent, candidate.darkGapShare), phraseContrast: phraseContrast(candidate.burstCv), callHeadroom, conceptFit, paletteDiscipline, themeAffinity };
}

/** Intent guard: keeps Calmer, Balanced and Wild genuinely different on the same song (plus or minus a few points). */
export function intentGuard(candidate: DirectorCandidateResult, rig: Pick<RigProfile, 'eligiblePulseCount'>, intent: DirectorIntent): number {
  const s = candidate.settings;
  const pl = s.pulseLock;
  if (intent === 'calmer') {
    return (s.density === 'sparse' && (!pl.enabled || pl.scope === 'peaks') ? 6 : 0) - (s.density === 'dense' || pl.scope === 'all' || pl.highCeiling ? 10 : 0);
  }
  if (intent === 'balanced') {
    return (s.density === 'normal' || (s.density === 'sparse' && s.visualConcept === 'piano_keys') ? 4 : 0) - (s.density === 'dense' && pl.highCeiling && s.visualConcept === 'off' ? 5 : 0);
  }
  return (s.density === 'dense' || pl.scope === 'all' ? 6 : 0) - ((!pl.enabled && rig.eligiblePulseCount > 0) || s.themeName === 'Warm White' ? 10 : 0);
}

/** 0..100 weighted objective for the intent, plus the intent guard. */
export function scoreDirectorCandidate(candidate: DirectorCandidateResult, pool: Pick<DirectorPool, 'song' | 'rig'>, intent: DirectorIntent): number {
  const sub = directorSubScores(candidate, pool, intent);
  const w = DIRECTOR_WEIGHTS[intent];
  const base =
    100 *
    (w.syncQuality * sub.syncQuality + w.pacingFit * sub.pacingFit + w.phraseContrast * sub.phraseContrast + w.callHeadroom * sub.callHeadroom + w.conceptFit * sub.conceptFit + w.paletteDiscipline * sub.paletteDiscipline + w.themeAffinity * sub.themeAffinity);
  return round(base + intentGuard(candidate, pool.rig, intent));
}

const headlineKey = (c: DirectorCandidateResult): string => `${c.settings.themeName}|${c.settings.visualConcept}|${c.settings.pulseLock.bandRouting ?? 'off'}`;

/**
 * Best first. Strict order is (score desc, calls asc, theme rank asc, canonical key asc), with one addition to the ADR: scores within
 * `SCORE_TIE_BAND` points of the best remaining one are a tie (the objective is not that precise), and a tie goes to the better palette
 * fit first, then fewer calls. Measured on Carol of the Bells the alternate palette beat the song's own palette by 0.2 points on call
 * headroom alone; the ADR's acceptance rule (Carol picks Advent) needs this.
 */
function orderEntries(entries: readonly DirectorRankedEntry[], themeRank: ReadonlyMap<string, number>): DirectorRankedEntry[] {
  const rankOf = (e: DirectorRankedEntry): number => themeRank.get(e.candidate.settings.themeName) ?? 99;
  const strict = (a: DirectorRankedEntry, b: DirectorRankedEntry): number =>
    b.score - a.score || a.candidate.calls - b.candidate.calls || rankOf(a) - rankOf(b) || compareByCodePoint(a.candidate.key, b.candidate.key);
  const tie = (a: DirectorRankedEntry, b: DirectorRankedEntry): number =>
    rankOf(a) - rankOf(b) || a.candidate.calls - b.candidate.calls || b.score - a.score || compareByCodePoint(a.candidate.key, b.candidate.key);
  const remaining = [...entries].sort(strict);
  const out: DirectorRankedEntry[] = [];
  while (remaining.length > 0) {
    const lead = remaining[0].score;
    let best = 0;
    for (let i = 1; i < remaining.length; i++) {
      if (remaining[i].score >= lead - SCORE_TIE_BAND && tie(remaining[i], remaining[best]) < 0) best = i;
    }
    out.push(remaining.splice(best, 1)[0]);
  }
  return out;
}

const scoreAll = (pool: DirectorPool, intent: DirectorIntent): DirectorRankedEntry[] =>
  pool.candidates.filter(c => c.feasible || pool.usedFallback).map(candidate => ({ candidate, score: scoreDirectorCandidate(candidate, pool, intent) }));

/**
 * The ranked choices for an intent: feasible candidates, best first (`orderEntries`). Rank 0 is always the best. Rank 1 is the best
 * runner-up that looks different (another palette, concept or band routing) when one is within 8 points of rank 0, so `Try another`
 * never offers the same look twice in a row. At most `MAX_DIRECTOR_CHOICES` entries.
 *
 * Another addition to the ADR (its Slice 2 acceptance asks for it): Balanced is the anchor. Calmer only offers shows with fewer calls than
 * Balanced's pick and Wild only shows with more (when no such show exists the intent keeps every candidate), so Calmer <= Balanced <= Wild
 * in calls always holds. On Carol the piano-keys shows cost about the same whatever the density, so the scores alone left Calmer and
 * Wild on the same, or an inverted, call count.
 */
export function rankCandidatesForIntent(pool: DirectorPool, intent: DirectorIntent): DirectorRankedEntry[] {
  const themeRankFor = (i: DirectorIntent): Map<string, number> => new Map(rankThemesForSong(pool.song, i).map((t, n) => [t.name, n] as const));
  const scored = scoreAll(pool, intent);
  const themeRank = themeRankFor(intent);
  let ordered = orderEntries(scored, themeRank);
  if (intent !== 'balanced' && !pool.usedFallback) {
    const anchor = orderEntries(scoreAll(pool, 'balanced'), themeRankFor('balanced'))[0];
    if (anchor) {
      const side = (e: DirectorRankedEntry, strict: boolean): boolean =>
        intent === 'calmer'
          ? strict ? e.candidate.calls < anchor.candidate.calls : e.candidate.calls <= anchor.candidate.calls
          : strict ? e.candidate.calls > anchor.candidate.calls : e.candidate.calls >= anchor.candidate.calls;
      const strictSide = scored.filter(e => side(e, true));
      const onSide = strictSide.length > 0 ? strictSide : scored.filter(e => side(e, false));
      // The shows on the right side come first, the rest follow, so `Try another` still has plenty to offer.
      const first = orderEntries(onSide, themeRank);
      ordered = [...first, ...ordered.filter(e => !first.includes(e))];
    }
  }
  const top = ordered.slice(0, MAX_DIRECTOR_CHOICES);
  if (top.length >= 3 && headlineKey(top[1].candidate) === headlineKey(top[0].candidate)) {
    const j = top.findIndex((entry, i) => i >= 2 && headlineKey(entry.candidate) !== headlineKey(top[0].candidate) && entry.score >= top[0].score - DIVERSITY_WINDOW_POINTS);
    if (j > 1) {
      const [promoted] = top.splice(j, 1);
      top.splice(1, 0, promoted);
    }
  }
  return top;
}

/** Pick rank `rankIndex` (wrapped into range) for an intent and explain it. */
export function pickFromPool(pool: DirectorPool, intent: DirectorIntent, rankIndex = 0): DirectorPick {
  const ranked = rankCandidatesForIntent(pool, intent);
  const count = ranked.length;
  const index = count > 0 ? ((Math.trunc(rankIndex) % count) + count) % count : 0;
  const entry = ranked[index];
  return {
    intent,
    rankIndex: index,
    candidateCount: count,
    candidate: entry.candidate,
    score: entry.score,
    explanation: explainDirectorPick(pool, entry.candidate, intent),
    usedFallback: pool.usedFallback
  };
}

/** The next `Try another` index (wraps to the top recommendation). */
export const nextDirectorRank = (rankIndex: number, candidateCount: number): number => (candidateCount > 0 ? (Math.max(0, Math.trunc(rankIndex)) + 1) % candidateCount : 0);

// ---------------------------------------------------------------------------------------------------------------
// plain-language explanation

const cap = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`);
const listWords = (parts: readonly string[]): string => (parts.length <= 1 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`);

function leadEffect(c: DirectorCandidateResult): string {
  const s = c.settings;
  if (s.visualConcept === 'piano_keys') return 'Piano Keys on your strips';
  if (!s.pulseLock.enabled) return 'gentle colour changes';
  if (s.pulseLock.bandRouting === 'auto') return 'flashes that follow different parts of the music';
  if (s.pulseLock.scope === 'all') return 'flashes through the whole song';
  if (s.pulseLock.scope === 'no_calm') return 'flashes everywhere except the quiet parts';
  return 'flashes on the loud parts';
}

function describeSong(song: SongProfile): string {
  const tempo = song.tempoBand === 'slow_hymn' ? 'A slow, gentle song' : song.tempoBand === 'upbeat_energetic' ? 'A fast, energetic song' : 'A mid-tempo song';
  const pace = song.bpm > 0 ? ` (about ${Math.round(song.bpm)} beats a minute)` : '';
  const traits: string[] = [];
  if (song.lockedSectionShare >= 0.25 || song.dominantMeter > 0) {
    traits.push(song.dominantMeter === 3 ? 'a repeating three-beat pattern' : 'a steady repeating pattern');
  }
  if (isMelodicPitched(song)) traits.push('a clear melody');
  if (isPercussiveBass(song)) traits.push('strong bass hits');
  else if (isBrightSparkle(song)) traits.push('bright, bell-like sparkle');
  if (song.sectionContrast >= 0.25) traits.push('big swings from quiet to loud');
  if (song.isSparseAmbient) traits.push('lots of quiet space');
  const with_ = traits.length > 0 ? ` with ${listWords(traits.slice(0, 3))}` : '';
  return cap(`${tempo}${pace}${with_}.`, 240);
}

function describeRig(rig: RigProfile, c: DirectorCandidateResult): string {
  const parts: string[] = [];
  if (rig.fastLocalCount > 0) {
    parts.push(
      c.settings.visualConcept === 'piano_keys'
        ? `your ${plural(rig.fastLocalCount, 'fast strip')} ${rig.fastLocalCount === 1 ? 'plays' : 'play'} the notes like piano keys`
        : `your ${plural(rig.fastLocalCount, 'fast strip')} ${rig.fastLocalCount === 1 ? 'takes' : 'take'} the quick changes`
    );
  }
  if (rig.slowLocalCount > 0) parts.push(`${plural(rig.slowLocalCount, 'slower network bulb')} ${rig.slowLocalCount === 1 ? 'adds' : 'add'} gentle colour`);
  if (rig.cloudCount > 0) parts.push(`${plural(rig.cloudCount, 'cloud bulb')} ${rig.cloudCount === 1 ? 'changes' : 'change'} only a few times a minute to stay inside ${rig.cloudCount === 1 ? 'its' : 'their'} limits`);
  if (rig.relayCount > 0) parts.push(`${plural(rig.relayCount, 'smart plug')} ${rig.relayCount === 1 ? 'switches' : 'switch'} slowly`);
  if (parts.length === 0) return 'No lights are switched on for the show yet, so there is nothing to assign.';
  const text = listWords(parts);
  return cap(`${text.charAt(0).toUpperCase()}${text.slice(1)}.`, 240);
}

function describeChoice(c: DirectorCandidateResult, intent: DirectorIntent): string {
  const feel = intent === 'calmer' ? 'Calmer feel: more rests and fewer changes.' : intent === 'wild' ? 'Wild feel: busier and brighter.' : 'Balanced feel: calm in the quiet parts, lively in the loud ones.';
  const hit = c.onsetsScored > 0 ? ` About ${Math.round(c.hitRate * 100)}% of the music's hits get a light change right on time.` : '';
  const budget = c.localCeiling > 0 ? ` It uses about ${Math.round((c.localCalls / c.localCeiling) * 100)}% of the call allowance for this song.` : '';
  return cap(`${feel}${hit}${budget}`, 240);
}

function describeWatchout(pool: DirectorPool, c: DirectorCandidateResult): string | undefined {
  const { song, rig } = pool;
  if (pool.usedFallback) return cap(c.feasible ? 'Every richer option went over a safety limit for your lights, so this is the plainest safe show.' : 'Even the plainest show goes over a limit for your lights. Check the call estimate before using it.', 240);
  if (rig.eligiblePulseCount === 0) return 'Your lights can only change slowly (cloud bulbs and plugs), so this show uses gentle colour changes rather than flashes.';
  if (!song.hasOnsets) return 'This song was analysed without note data, so the fit is a rough guess. Analyse the song again for a better one.';
  if (song.needsReanalysis && rig.pianoKeys.ok) return 'This song was analysed before note confidence existed. Analyse it again to unlock Piano Keys.';
  if (c.settings.visualConcept === 'piano_keys' && rig.fastLocalCount === 2) return 'With two strips, Piano Keys can only split the notes into low and high.';
  if (!rig.pianoKeys.ok && isMelodicPitched(song)) return 'This song has a clear melody, but Piano Keys needs at least two fast strips in the show.';
  return undefined;
}

/** Plain-language explanation of a pick: headline, what the song is, what the lights do, what the show does, one caveat. Never any internal term. */
export function explainDirectorPick(pool: DirectorPool, c: DirectorCandidateResult, intent: DirectorIntent): DirectorExplanation {
  const name = (THEME_PLAIN as Record<string, string>)[c.settings.themeName] ?? c.settings.themeName;
  const watchout = describeWatchout(pool, c);
  const plan = buildSongPlan({
    timeline: pool.planAnalysis.timeline,
    duration: pool.planAnalysis.duration,
    bpm: pool.planAnalysis.bpm,
    sections: [...pool.planSections],
    onsets: pool.planAnalysis.onsets
  });
  const moments = suggestMoments(plan, c.settings.variation);
  const planSummary = previewShowPlanSummary(pool.planAnalysis, [...pool.planSections], {
    name: c.settings.themeName,
    colors: []
  });
  const momentLine = formatMomentsSummary(moments);
  const showPlanSummary = cap(
    momentLine && momentLine !== 'No accent moments' ? `${planSummary}. Moments: ${momentLine}.` : planSummary,
    320
  );
  return {
    headline: cap(`${name} with ${leadEffect(c)}`, 120),
    songRead: describeSong(pool.song),
    rigRead: describeRig(pool.rig, c),
    choiceSummary: describeChoice(c, intent),
    ...(showPlanSummary ? { showPlanSummary } : {}),
    ...(watchout ? { watchout } : {})
  };
}

// ---------------------------------------------------------------------------------------------------------------
// the saved choice

/** The plan-settings snapshot of a candidate, built by the one builder the store uses (so it equals the store's own after the pick is applied). */
export function directorPlanSettings(settings: DirectorSettings, songKey: string, lights: readonly Light[]): PlanSettingsSnapshot {
  return planSettingsFor({
    songKey,
    themeName: settings.themeName,
    density: settings.density,
    premade: settings.premade,
    variation: settings.variation,
    allowDeviceEffects: settings.allowDeviceEffects,
    sceneAllowlist: settings.sceneAllowlist,
    pulseLock: settings.pulseLock,
    visualConcept: settings.visualConcept,
    lights
  });
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_TEXT = 240;
const MAX_HEADLINE = 120;
const cleanText = (value: unknown, max: number): string | undefined => {
  if (typeof value !== 'string') return undefined;
  // control characters out, whitespace collapsed, length capped (saved files are untrusted and these strings are rendered)
  const text = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  return text.length > 0 ? text : undefined;
};

/**
 * Validate an untrusted stored choice (saved show, imported file). Rebuilt field by field, so extra or prototype keys never survive.
 * Returns null for anything that is not a usable version-1 choice; a rank outside the range is clamped.
 */
export function sanitizeDirectorChoice(value: unknown): DirectorChoice | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) if (FORBIDDEN_KEYS.has(key)) return null;
  if (raw.version !== 1) return null;
  if (typeof raw.intent !== 'string' || !(DIRECTOR_INTENTS as readonly string[]).includes(raw.intent)) return null;
  if (!raw.pickedSettings || typeof raw.pickedSettings !== 'object' || Array.isArray(raw.pickedSettings)) return null;
  const pickedSettings = normalizePlanSettings(raw.pickedSettings as Partial<PlanSettingsSnapshot>);
  if (!pickedSettings.themeName) return null;
  const e = raw.explanation;
  if (!e || typeof e !== 'object' || Array.isArray(e)) return null;
  const ex = e as Record<string, unknown>;
  const headline = cleanText(ex.headline, MAX_HEADLINE);
  const songRead = cleanText(ex.songRead, MAX_TEXT);
  const rigRead = cleanText(ex.rigRead, MAX_TEXT);
  const choiceSummary = cleanText(ex.choiceSummary, MAX_TEXT);
  if (!headline || !songRead || !rigRead || !choiceSummary) return null;
  const watchout = cleanText(ex.watchout, MAX_TEXT);
  const showPlanSummary = cleanText(ex.showPlanSummary, 320);
  const count = finiteNum(raw.candidateCount) ? Math.min(MAX_DIRECTOR_CHOICES, Math.max(1, Math.round(raw.candidateCount))) : 1;
  const rank = finiteNum(raw.rankIndex) ? Math.min(count - 1, Math.max(0, Math.round(raw.rankIndex))) : 0;
  return {
    version: 1,
    intent: raw.intent as DirectorIntent,
    rankIndex: rank,
    candidateCount: count,
    pickedSettings,
    ...(raw.customised === true ? { customised: true as const } : {}),
    explanation: {
      headline,
      songRead,
      rigRead,
      choiceSummary,
      ...(showPlanSummary ? { showPlanSummary } : {}),
      ...(watchout ? { watchout } : {})
    }
  };
}

/**
 * What loading a saved show does with its stored choice: validate it, then rewrite the song key to the song that is loaded now (the show
 * carries its own analysis), exactly as `restoreGeneratedSnapshot` does, so a reload or rename never makes the show look customised.
 */
export function restoreDirectorChoice(stored: unknown, analysis: { duration: number; bpm: number; timeline?: readonly unknown[] } | null | undefined): DirectorChoice | null {
  const safe = sanitizeDirectorChoice(stored);
  if (!safe) return null;
  return { ...safe, pickedSettings: { ...safe.pickedSettings, showKey: songKeyFor(analysis).slice(0, 240) } };
}

/** The choice to store for a pick (the store fills `pickedSettings` from the generation it just made). */
export function buildDirectorChoice(pick: DirectorPick, pickedSettings: PlanSettingsSnapshot): DirectorChoice {
  return { version: 1, intent: pick.intent, rankIndex: pick.rankIndex, candidateCount: pick.candidateCount, pickedSettings, explanation: pick.explanation };
}
