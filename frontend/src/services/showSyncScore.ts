/**
 * Sync score: numbers instead of opinion about how well a generated show reacts to its music.
 *
 * Pure and deterministic (no Vue, no browser globals, no `Math.random`): the same cues, onsets and options always give
 * the same result, so a before/after comparison of two plans is a fair one. Local only: nothing here calls a service.
 *
 * INPUT: the show's cues after the in-show filter (`cuesInShow`), the lights, the analyzer's onsets, an optional beat
 * grid, the song duration and its sections. A cue is a command, its `startTime` is when it fires.
 *
 * LIGHT CHANGES. Per light the cues are replayed as a state (lit?, brightness 0-100, colour). A cue is a *change* when
 * the light was dark and is now lit ("on"), brightness rose by at least `minBrightnessStep` points ("rise"), the colour
 * moved by at least `minColorDistance` (RGB distance, "colour"; wins over a simultaneous brightness drop, because a new
 * colour is a new look, not the release of a flash), brightness fell by at least the step with the same colour ("fall"),
 * a lit light went dark ("off"), or an effect or scene starts ("effect"). A static cue that cuts a running effect short
 * is a "colour" change. A cue that does not change what the viewer sees is a call but not a change.
 * "Onset-like" changes are on, rise, colour and effect (a flash starting); falls and offs are the release of a flash and
 * are not judged against the music (the reference-clip analysis excludes falling edges the same way).
 *
 * METRICS (tolerance `toleranceSec`, default 60 ms; a light's own window is tolerance + its latency allowance, so a
 * slow lamp is not judged by the window of a LAN strip; the window is symmetric: late and early both count).
 *   (a) onset hit rate = strength-weighted share of onsets that have an onset-like change within the window. Onsets that
 *       fall inside a rest block are ignored (rest blocks: given, or found as stretches where every light is dark for
 *       >= `restMinSec`, default 1.5 s: a deliberate dark bar is not a miss).
 *   (b) precision = share of onset-like changes within the window of an onset or a beat.
 *   (c) baseline: the same two numbers with the reference points (onsets and beats together) circularly shifted by a
 *       seeded random offset (kept at least 2 s from zero, so count, spacing and strength weights are preserved and only
 *       the relation to the lights is broken); mean over `baselineShuffles` (default 100). lift = actual - baseline.
 *       liftNorm = lift / (1 - baseline) clamped to 0..1: the share of the possible improvement over chance that the
 *       show achieved; 0 when chance already hits 90% or more (the window cannot then tell a locked show from random).
 *       Raw rates are high when onsets are dense, so read the lift, not the rate.
 *   (d) burstiness = coefficient of variation (sd / mean) of the number of show moments (changes of any light merged
 *       within 50 ms) in 0.5 s windows. 0 is a metronome; 1 or more is clusters and holds.
 *   (e) dark-gap = share of the song that lies in a stretch of at least `minGapSec` (0.4 s) where no light changes
 *       and no effect animates: every in-show light is dark or static. `allDarkShare` is the share where every light is dark.
 *   (f) distinct hue count per section: colours (8 hue buckets of 45 degrees; near-white counted apart) of the lit cues
 *       that start in the section. A cue whose colours the designer cannot see counts as the full 8: a rainbow or
 *       colorloop effect, an effect theme of rainbow or colorloop, a LIFX colorloop or morph, a named device scene
 *       (`nativeEffectName`) and a Govee music mode (`goveeMusicMode`).
 *   (g) calls per transport against that transport's ceiling per light (`TRANSPORT_CALL_CEILING`): local LAN 20 per 1 s
 *       (LIFX LAN about 20 messages/s), cloud 10 per 60 s sliding window (`CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE`, the
 *       Govee control limit in limits.md, also what the planner and `showCallEstimate` budget), relay 2 per 1 s (one per
 *       0.5 s). A cue is counted under cloud_iot, whatever its light's transport, when it reaches the Govee cloud: a scene cue
 *       on a strip that has a `sceneEntityId` and a music-mode cue on a strip that has a `musicModeEntityId`. Every cue
 *       counts as one call; the exporter's grouping lowers the real count, so this is the worst case.
 *
 * REACTIVITY (0-100), simple on purpose:
 *   100 * (0.45 * hitLiftNorm + 0.25 * precisionLiftNorm + 0.15 * liveness + 0.15 * contrast) - 10 per transport over
 *   its ceiling (at most 30), floored at 0, where
 *     liveness = 1 - min(1, darkGapShare / 0.5)     (a show with half its time dead scores 0 here)
 *     contrast = min(1, burstinessCv / BURSTINESS_TARGET_CV)
 *   Reactivity is about being tied to the music; hue count is reported and judged in the verdicts but not scored.
 *   The weights and targets are a judgement, not a fitted model: use the number to compare two plans of the same song
 *   and the components to see why, not as an absolute grade. Bands: >= 70 locked to the music, 40-69 partly, < 40 mostly not.
 */
import { EffectTheme, EffectType, TRANSPORT_MIN_CUE_SPACING, getTransportType, getLatencyClass } from '../types/models';
import type { Effect, Light, TransportType } from '../types/models';
import { isInShow } from './lightsInShow';
import { CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE } from './sceneChoreographer';
import { hasSceneEntity, isSceneCueParameters } from './stripScenes';

// ---------- public types ----------

/** The slice of an `Effect` the score reads (a full `Effect` fits). */
export type SyncScoreCue = Pick<Effect, 'lightId' | 'startTime' | 'type' | 'parameters'> & { endTime?: number };
/** The slice of a `Light` the score reads. */
export type SyncScoreLight = Pick<Light, 'id' | 'type'> &
  Partial<Pick<Light, 'transportType' | 'inShow' | 'name' | 'entityId' | 'sceneEntityId' | 'musicModeEntityId'>>;
export interface SyncScoreOnset { time: number; strength: number }
export interface SyncScoreSection { startTime: number; endTime: number; label?: string; sectionType?: string }
export interface TimeSpan { start: number; end: number }

export interface SyncScoreOptions {
  /** Half-width of the window around a reference point, seconds (default 0.06). */
  toleranceSec?: number;
  /** Extra half-width per transport, seconds (a number applies to every light). Default 0 everywhere. */
  latencyAllowanceSec?: number | Partial<Record<TransportType, number>>;
  /** Extra half-width per light id, seconds; wins over the transport value. See `latencyAllowanceForLights`. */
  latencyAllowanceByLight?: Record<string, number>;
  /** Shuffled-reference runs for the baseline (default 100). */
  baselineShuffles?: number;
  /** Seed of the baseline shuffles (default 1). */
  seed?: number;
  /** Smallest brightness step that counts as a change, 0-100 points (default 10). */
  minBrightnessStep?: number;
  /** Smallest RGB distance (0-441) that counts as a colour change (default 80). */
  minColorDistance?: number;
  /** Changes of any light closer than this form one show moment, seconds (default 0.05). */
  momentMergeSec?: number;
  /** Window for burstiness, seconds (default 0.5). */
  burstWindowSec?: number;
  /** Shortest change-free stretch that counts as a dark gap, seconds (default 0.4). */
  minGapSec?: number;
  /** Shortest all-dark stretch treated as a deliberate rest when `restBlocks` is not given, seconds (default 1.5). */
  restMinSec?: number;
  /** Rest blocks to ignore onsets in. When absent they are found from the cues. */
  restBlocks?: readonly TimeSpan[];
}

export interface SyncScoreInput {
  /** Cues after the in-show filter. Cues of a light with `inShow === false` are dropped here too. */
  cues: readonly SyncScoreCue[];
  lights: readonly SyncScoreLight[];
  onsets: readonly SyncScoreOnset[];
  /** Beat times in seconds (see `beatTimesFromTimeline`). Optional; only precision uses it. */
  beats?: readonly number[];
  duration: number;
  sections?: readonly SyncScoreSection[];
  options?: SyncScoreOptions;
}

export type SyncChangeKind = 'on' | 'rise' | 'colour' | 'effect' | 'fall' | 'off';

export interface SyncChange {
  time: number;
  lightId: string;
  kind: SyncChangeKind;
  /** Half-width of this change's window (tolerance + the light's latency allowance), seconds. */
  halfWidth: number;
}

export interface AlignmentMetric {
  /** Observed share, 0..1 (hit rate: strength-weighted). */
  rate: number;
  /** Mean share over the shuffled references. */
  baseline: number;
  /** rate - baseline. */
  lift: number;
  /** lift / (1 - baseline), clamped to 0..1. */
  liftNorm: number;
}

export interface TransportCalls {
  transport: TransportType;
  lights: number;
  calls: number;
  /** Calls per second over the whole song, all lights of this transport together. */
  callsPerSec: number;
  /** Highest calls per second any one light reaches in its busiest window (`peakInWindow / windowSec`). */
  peakPerLightPerSec: number;
  /** `ceilingInWindow / windowSec`. */
  ceilingPerLightPerSec: number;
  /** Length of the sliding window the ceiling is stated in: 1 s for LAN and relay, 60 s for the Govee cloud. */
  windowSec: number;
  /** Most calls any one light makes inside one window. */
  peakInWindow: number;
  /** Most calls one light may make inside one window. */
  ceilingInWindow: number;
  over: boolean;
}

export interface SectionHues {
  index: number;
  label: string;
  startTime: number;
  endTime: number;
  cues: number;
  /** Distinct hue buckets (0-8). */
  hues: number;
  /** A near-white colour was used. */
  white: boolean;
}

export interface SyncScoreResult {
  tolerance: { toleranceSec: number; latencyAllowedLights: number; maxHalfWidthSec: number };
  counts: {
    cues: number;
    changes: number;
    onsetLikeChanges: number;
    onsets: number;
    onsetsScored: number;
    onsetsIgnoredInRest: number;
    restBlocks: TimeSpan[];
  };
  hit: AlignmentMetric & { unweightedRate: number };
  precision: AlignmentMetric;
  burstiness: { cv: number; windows: number; meanMomentsPerWindow: number; moments: number };
  gaps: { darkGapShare: number; darkGapPct: number; longestGapSec: number; gapCount: number; allDarkShare: number };
  hues: { sections: SectionHues[]; max: number; mean: number };
  transports: TransportCalls[];
  reactivity: number;
  components: { hitLiftNorm: number; precisionLiftNorm: number; liveness: number; contrast: number; ceilingPenalty: number };
  verdicts: string[];
}

// ---------- constants ----------

/** The CV of moments per window that earns full contrast credit: about the CV of a Poisson stream at one moment per window. */
export const BURSTINESS_TARGET_CV = 1;
/** Dead-air share at which liveness reaches 0. */
export const DEAD_AIR_LIMIT = 0.5;
const WEIGHTS = { hit: 0.45, precision: 0.25, liveness: 0.15, contrast: 0.15 };
const CEILING_PENALTY_EACH = 10;
const CEILING_PENALTY_MAX = 30;
const MIN_SHIFT_SEC = 2;
/** Chance must leave at least this much room (1 - baseline) for the lift to be normalised; otherwise the window cannot tell the show from random and liftNorm is 0. */
const MIN_HEADROOM = 0.1;
const EPS = 1e-9;

/**
 * What one light of a transport can take: `calls` inside any sliding window of `windowSec`. LAN: LIFX about 20
 * messages/s per device (limits.md; Govee LAN has no published limit). Cloud: `CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE`
 * (10) per 60 s, the stricter Govee control tier in limits.md that the planner and `showCallEstimate` also budget.
 * Relay: the planner's minimum cue spacing (0.5 s) as calls per second.
 */
export const TRANSPORT_CALL_CEILING: Record<TransportType, { calls: number; windowSec: number }> = {
  local_lan: { calls: 20, windowSec: 1 },
  cloud_iot: { calls: CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE, windowSec: 60 },
  relay_switch: { calls: Math.round(1 / TRANSPORT_MIN_CUE_SPACING.relay_switch), windowSec: 1 },
};

/** `TRANSPORT_CALL_CEILING` as calls per second per light (cloud: 10 / 60). */
export const TRANSPORT_CALL_CEILING_PER_LIGHT: Record<TransportType, number> = {
  local_lan: TRANSPORT_CALL_CEILING.local_lan.calls / TRANSPORT_CALL_CEILING.local_lan.windowSec,
  cloud_iot: TRANSPORT_CALL_CEILING.cloud_iot.calls / TRANSPORT_CALL_CEILING.cloud_iot.windowSec,
  relay_switch: TRANSPORT_CALL_CEILING.relay_switch.calls / TRANSPORT_CALL_CEILING.relay_switch.windowSec,
};

/** Measured Home Assistant call time of a slow light (LIFX about 360 ms, limits.md): its window allowance in `latencyAllowanceForLights`. */
export const SLOW_LIGHT_LATENCY_SEC = 0.36;

// ---------- small helpers ----------

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const mean = (a: readonly number[]): number => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0);
const pct = (v: number): string => `${(v * 100).toFixed(0)}%`;
const round = (v: number, d = 3): number => Math.round(v * 10 ** d) / 10 ** d;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** First index in the sorted array whose value is >= x. */
function lowerBound(sorted: ArrayLike<number>, x: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function nearestDistance(sorted: ArrayLike<number>, x: number): number {
  const i = lowerBound(sorted, x);
  return Math.min(i < sorted.length ? sorted[i] - x : Infinity, i > 0 ? x - sorted[i - 1] : Infinity);
}

function inSpans(spans: readonly TimeSpan[], t: number): boolean {
  for (const s of spans) if (t >= s.start && t < s.end) return true;
  return false;
}

function mergeSpans(spans: readonly TimeSpan[]): TimeSpan[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  const out: TimeSpan[] = [];
  for (const s of sorted) {
    const last = out[out.length - 1];
    if (last && s.start <= last.end + EPS) last.end = Math.max(last.end, s.end);
    else out.push({ start: s.start, end: s.end });
  }
  return out;
}

/** Beat times (seconds) from analyzer timeline points flagged `beat`; flags within 0.2 s of the previous beat are one beat. */
export function beatTimesFromTimeline(timeline: readonly { time: number; beat: boolean }[]): number[] {
  const out: number[] = [];
  for (const p of timeline) {
    if (!p.beat) continue;
    if (out.length === 0 || p.time - out[out.length - 1] > 0.2) out.push(p.time);
  }
  return out;
}

/**
 * Per-light latency allowance for a rig: a light the exporter treats as slow (`getLatencyClass`, e.g. LIFX) gets
 * `slowSec` (default `SLOW_LIGHT_LATENCY_SEC`), every other light 0.
 */
export function latencyAllowanceForLights(
  lights: readonly Pick<Light, 'id' | 'type' | 'transportType' | 'entityId'>[],
  slowSec = SLOW_LIGHT_LATENCY_SEC
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const light of lights) out[light.id] = getLatencyClass(light) === 'slow' ? slowSec : 0;
  return out;
}

// ---------- colour ----------

type Rgb = { r: number; g: number; b: number };

const rgbDistance = (a: Rgb, b: Rgb): number => Math.hypot(a.r - b.r, a.g - b.g, a.b - b.b);

/** Hue bucket 0-7 (45 degrees each, red first) or 'white' for a colour with little saturation. */
function hueBucket(c: Rgb): number | 'white' {
  const max = Math.max(c.r, c.g, c.b);
  const min = Math.min(c.r, c.g, c.b);
  const delta = max - min;
  if (max <= 0 || delta / max < 0.25) return 'white';
  let hue: number;
  if (max === c.r) hue = ((c.g - c.b) / delta) % 6;
  else if (max === c.g) hue = (c.b - c.r) / delta + 2;
  else hue = (c.r - c.g) / delta + 4;
  const degrees = (((hue * 60) % 360) + 360) % 360;
  return Math.floor(((degrees + 22.5) % 360) / 45);
}

// ---------- change extraction ----------

const EFFECT_TYPES: ReadonlySet<string> = new Set([EffectType.Strobe, EffectType.Rainbow, EffectType.Colorloop, EffectType.Scrolling, EffectType.Pulse]);
const ANIMATED_PATTERNS: ReadonlySet<string> = new Set(['scroll', 'strobe', 'wave']);

function isEffectCue(cue: SyncScoreCue): boolean {
  const p = cue.parameters;
  return (
    EFFECT_TYPES.has(cue.type) ||
    !!p.nativeEffectName || !!p.lifxEffect || !!p.goveeMusicMode ||
    (p.segmentPattern !== undefined && ANIMATED_PATTERNS.has(p.segmentPattern)) ||
    (p.effectTheme !== undefined && p.effectTheme !== EffectTheme.None)
  );
}

/** Colours the designer cannot see, counted as the full 8 hue buckets (see header (f)). */
export function isFullSpectrumCue(cue: SyncScoreCue): boolean {
  const p = cue.parameters;
  return (
    cue.type === EffectType.Rainbow || cue.type === EffectType.Colorloop ||
    p.effectTheme === EffectTheme.Rainbow || p.effectTheme === EffectTheme.Colorloop ||
    p.lifxEffect === 'colorloop' || p.lifxEffect === 'morph' ||
    !!p.nativeEffectName || !!p.goveeMusicMode
  );
}

/**
 * The transport a cue travels on: cloud_iot when it reaches the Govee cloud whatever its light's own tier (a scene cue on a
 * strip with a `sceneEntityId`, a music-mode cue on a strip with a `musicModeEntityId`, the way the exporter routes them),
 * otherwise the light's transport. A cue of an unknown light is local.
 */
export function cueTransport(cue: SyncScoreCue, light: SyncScoreLight | undefined): TransportType {
  if (!light) return 'local_lan';
  const p = cue.parameters;
  if (isSceneCueParameters(p) && hasSceneEntity({ entityId: light.entityId ?? '', sceneEntityId: light.sceneEntityId })) return 'cloud_iot';
  if (p.goveeMusicMode && light.musicModeEntityId) return 'cloud_iot';
  return getTransportType(light);
}

/** Latency allowance (seconds) for a light: its per-light value, else the value of the transport the cue travels on. */
export function latencyAllowanceFor(options: SyncScoreOptions, light: SyncScoreLight | undefined, transport: TransportType): number {
  const byLight = light ? options.latencyAllowanceByLight?.[light.id] : undefined;
  if (byLight !== undefined) return Math.max(0, byLight);
  const spec = options.latencyAllowanceSec;
  if (typeof spec === 'number') return Math.max(0, spec);
  return Math.max(0, spec?.[transport] ?? 0);
}

interface Extracted {
  changes: SyncChange[];
  /** Spans where an effect animates (nothing is static there). */
  animatedSpans: TimeSpan[];
  /** Spans where each light is lit, per light. */
  litSpans: TimeSpan[];
  /** Cue colours (and whether the cue is a rainbow-like effect) with their start times, for hue counts. */
  colourCues: Array<{ time: number; colour?: Rgb; extra: Rgb[]; fullSpectrum: boolean }>;
}

/** Replay the cues of every light as a state and list what changed. Cues of lights not in the show are skipped. */
export function extractLightChanges(
  cues: readonly SyncScoreCue[],
  lights: readonly SyncScoreLight[],
  duration: number,
  options: SyncScoreOptions = {}
): Extracted {
  const tolerance = options.toleranceSec ?? 0.06;
  const step = options.minBrightnessStep ?? 10;
  const minColour = options.minColorDistance ?? 80;
  const lightsById = new Map(lights.map(l => [l.id, l]));

  const byLight = new Map<string, SyncScoreCue[]>();
  for (const cue of cues) {
    const light = lightsById.get(cue.lightId);
    if (light && !isInShow(light)) continue;
    const list = byLight.get(cue.lightId);
    if (list) list.push(cue);
    else byLight.set(cue.lightId, [cue]);
  }

  const out: Extracted = { changes: [], animatedSpans: [], litSpans: [], colourCues: [] };
  for (const [lightId, list] of byLight) {
    const light = lightsById.get(lightId);
    const sorted = list.map((cue, i) => ({ cue, i })).sort((a, b) => a.cue.startTime - b.cue.startTime || a.i - b.i).map(e => e.cue);
    let on = false;
    let bright = 0;
    let colour: Rgb | undefined;
    let litSince = 0;
    let animatedUntil = -Infinity;
    const push = (time: number, kind: SyncChangeKind, cue: SyncScoreCue) =>
      out.changes.push({ time, lightId, kind, halfWidth: tolerance + latencyAllowanceFor(options, light, cueTransport(cue, light)) });

    sorted.forEach((cue, idx) => {
      const t = cue.startTime;
      const p = cue.parameters;
      const next = sorted[idx + 1];
      const interrupted = animatedUntil > t;
      const effect = isEffectCue(cue);
      const wasOn = on;
      const prevBright = bright;
      const prevColour = colour;

      if (effect) {
        on = p.state === false ? false : true;
        bright = on ? (p.brightness ?? (wasOn ? bright : 100)) : 0;
        if (p.color) colour = p.color;
        if (on) {
          // the span stops where the light's next cue starts; the effect's own end is what a following static cue interrupts
          const ownEnd = Math.min(cue.endTime ?? t, duration);
          const end = Math.min(ownEnd, next ? next.startTime : duration);
          if (end > t) out.animatedSpans.push({ start: t, end });
          animatedUntil = ownEnd > t ? ownEnd : -Infinity;
          push(t, 'effect', cue);
        } else if (wasOn) push(t, 'off', cue);
      } else {
        animatedUntil = -Infinity; // a static cue ends any running effect once
        const off = p.state === false || (p.brightness !== undefined && p.brightness < 1);
        on = !off;
        bright = off ? 0 : (p.brightness ?? (wasOn ? bright : 100));
        if (p.color && !off) colour = p.color;
        if (!wasOn && on) push(t, 'on', cue);
        else if (wasOn && !on) push(t, 'off', cue);
        else if (wasOn && on) {
          const colourMoved = !!colour && !!prevColour && rgbDistance(colour, prevColour) >= minColour;
          if (bright - prevBright >= step) push(t, 'rise', cue);
          else if (colourMoved || interrupted) push(t, 'colour', cue); // a new colour beats a simultaneous brightness drop
          else if (prevBright - bright >= step) push(t, 'fall', cue);
        }
      }

      if (on && !wasOn) litSince = t;
      if (!on && wasOn) out.litSpans.push({ start: litSince, end: t });
      if (on) {
        const fullSpectrum = isFullSpectrumCue(cue);
        out.colourCues.push({ time: t, colour: p.color, extra: p.segmentColors ?? [], fullSpectrum });
      }
    });
    if (on) out.litSpans.push({ start: litSince, end: Math.max(litSince, duration) });
  }
  out.changes.sort((a, b) => a.time - b.time);
  return out;
}

// ---------- alignment ----------

export const isOnsetLike = (k: SyncChangeKind): boolean => k !== 'fall' && k !== 'off';

interface AlignInput {
  /** Onset-like changes sorted by time. */
  changes: readonly SyncChange[];
  onsets: readonly SyncScoreOnset[];
  beats: readonly number[];
  duration: number;
  rests: readonly TimeSpan[];
}

interface AlignSample { hit: number; unweightedHit: number; precision: number; scored: number }

function alignmentSample(input: AlignInput, offset: number): AlignSample {
  const { changes, onsets, beats, duration, rests } = input;
  const times = new Float64Array(changes.length);
  let maxHalf = 0;
  changes.forEach((c, i) => {
    times[i] = c.time;
    if (c.halfWidth > maxHalf) maxHalf = c.halfWidth;
  });
  const shift = (t: number): number => (offset === 0 ? t : (((t + offset) % duration) + duration) % duration);

  let weightSum = 0;
  let weightHit = 0;
  let scored = 0;
  let hits = 0;
  for (const o of onsets) {
    const t = shift(o.time);
    if (inSpans(rests, t)) continue;
    const w = Math.max(0, o.strength);
    weightSum += w;
    scored++;
    let hit = false;
    for (let i = lowerBound(times, t - maxHalf - EPS); i < times.length && times[i] <= t + maxHalf + EPS; i++) {
      if (Math.abs(times[i] - t) <= changes[i].halfWidth + EPS) { hit = true; break; }
    }
    if (hit) { weightHit += w; hits++; }
  }
  // all strengths zero: fall back to a plain count
  const hitRate = scored === 0 ? 0 : weightSum > 0 ? weightHit / weightSum : hits / scored;

  const refs = new Float64Array(onsets.length + beats.length);
  onsets.forEach((o, i) => { refs[i] = shift(o.time); });
  beats.forEach((b, i) => { refs[onsets.length + i] = shift(b); });
  refs.sort();
  let near = 0;
  for (const c of changes) if (nearestDistance(refs, c.time) <= c.halfWidth + EPS) near++;
  return {
    hit: hitRate,
    unweightedHit: scored === 0 ? 0 : hits / scored,
    precision: changes.length === 0 ? 0 : near / changes.length,
    scored,
  };
}

function metric(rate: number, baseline: number): AlignmentMetric {
  const lift = rate - baseline;
  const headroom = 1 - baseline;
  return { rate, baseline, lift, liftNorm: headroom >= MIN_HEADROOM ? clamp01(lift / headroom) : 0 };
}

/** Actual and seeded-shuffle alignment of a change list against onsets and beats (`scoreShowSync` calls it; exported for checks and tools). */
export function alignmentAgainstBaseline(input: AlignInput, shuffles: number, seed: number): { hit: AlignmentMetric & { unweightedRate: number }; precision: AlignmentMetric; scored: number } {
  const actual = alignmentSample(input, 0);
  const rnd = mulberry32(seed);
  const minShift = Math.min(MIN_SHIFT_SEC, input.duration * 0.1);
  const hitBase: number[] = [];
  const precBase: number[] = [];
  for (let i = 0; i < shuffles; i++) {
    const offset = minShift + rnd() * Math.max(0, input.duration - 2 * minShift);
    const s = alignmentSample(input, offset);
    if (s.scored > 0) hitBase.push(s.hit);
    precBase.push(s.precision);
  }
  return {
    hit: { ...metric(actual.hit, mean(hitBase)), unweightedRate: actual.unweightedHit },
    precision: metric(actual.precision, mean(precBase)),
    scored: actual.scored,
  };
}

// ---------- burstiness, gaps, rests ----------

/** Show moments: change times of any light, merged when within `merge` seconds of the moment's first change. */
export function showMoments(times: readonly number[], merge: number): number[] {
  const out: number[] = [];
  for (const t of [...times].sort((a, b) => a - b)) {
    if (out.length === 0 || t - out[out.length - 1] > merge) out.push(t);
  }
  return out;
}

export function burstiness(moments: readonly number[], duration: number, windowSec: number): { cv: number; windows: number; meanMomentsPerWindow: number } {
  const windows = Math.max(1, Math.ceil(duration / windowSec - EPS));
  const counts = new Array<number>(windows).fill(0);
  for (const t of moments) {
    if (t < 0 || t >= duration) continue;
    counts[Math.min(windows - 1, Math.floor(t / windowSec))]++;
  }
  const m = mean(counts);
  if (m <= 0) return { cv: 0, windows, meanMomentsPerWindow: 0 };
  const variance = mean(counts.map(c => (c - m) ** 2));
  return { cv: Math.sqrt(variance) / m, windows, meanMomentsPerWindow: m };
}

/** Change-free stretches of at least `minGap` seconds over [0, duration]; `activity` are moments (zero length) and animated spans. */
export function changeFreeGaps(activity: readonly TimeSpan[], duration: number, minGap: number): { share: number; longest: number; count: number } {
  const sorted = [...activity].sort((a, b) => a.start - b.start);
  let cursor = 0;
  let total = 0;
  let longest = 0;
  let count = 0;
  const take = (gap: number) => {
    if (gap >= minGap - EPS) { total += gap; count++; if (gap > longest) longest = gap; }
  };
  for (const a of sorted) {
    if (a.start >= duration) break;
    take(a.start - cursor);
    cursor = Math.max(cursor, Math.min(duration, a.end));
  }
  take(duration - cursor);
  return { share: duration > 0 ? total / duration : 0, longest, count };
}

/** Stretches of [0, duration] where no light is lit, at least `minSec` long. */
export function allDarkSpans(litSpans: readonly TimeSpan[], duration: number, minSec: number): { spans: TimeSpan[]; share: number } {
  const lit = mergeSpans(litSpans.map(s => ({ start: Math.max(0, s.start), end: Math.min(duration, s.end) })).filter(s => s.end > s.start));
  const dark: TimeSpan[] = [];
  let cursor = 0;
  for (const s of lit) {
    if (s.start > cursor) dark.push({ start: cursor, end: s.start });
    cursor = Math.max(cursor, s.end);
  }
  if (cursor < duration) dark.push({ start: cursor, end: duration });
  const total = dark.reduce((s, d) => s + (d.end - d.start), 0);
  return { spans: dark.filter(d => d.end - d.start >= minSec - EPS), share: duration > 0 ? total / duration : 0 };
}

// ---------- calls per transport ----------

function peakInWindow(times: readonly number[], windowSec: number): number {
  const t = [...times].sort((a, b) => a - b);
  let best = 0;
  let j = 0;
  for (let i = 0; i < t.length; i++) {
    if (j < i) j = i;
    while (j < t.length && t[j] < t[i] + windowSec - EPS) j++;
    if (j - i > best) best = j - i;
  }
  return best;
}

/** `cues` must already be the in-show cues inside the song. */
function transportCalls(cues: readonly SyncScoreCue[], lightsById: ReadonlyMap<string, SyncScoreLight>, duration: number): TransportCalls[] {
  const groups = new Map<TransportType, { lightIds: Set<string>; byLight: Map<string, number[]> }>();
  for (const cue of cues) {
    const transport = cueTransport(cue, lightsById.get(cue.lightId));
    let g = groups.get(transport);
    if (!g) groups.set(transport, (g = { lightIds: new Set(), byLight: new Map() }));
    g.lightIds.add(cue.lightId);
    const times = g.byLight.get(cue.lightId);
    if (times) times.push(cue.startTime);
    else g.byLight.set(cue.lightId, [cue.startTime]);
  }
  const order: TransportType[] = ['local_lan', 'cloud_iot', 'relay_switch'];
  const out: TransportCalls[] = [];
  for (const transport of order) {
    const g = groups.get(transport);
    if (!g) continue;
    const { calls: allowed, windowSec } = TRANSPORT_CALL_CEILING[transport];
    let calls = 0;
    let peak = 0;
    for (const times of g.byLight.values()) {
      calls += times.length;
      peak = Math.max(peak, peakInWindow(times, windowSec));
    }
    out.push({
      transport,
      lights: g.lightIds.size,
      calls,
      callsPerSec: duration > 0 ? calls / duration : 0,
      peakPerLightPerSec: peak / windowSec,
      ceilingPerLightPerSec: allowed / windowSec,
      windowSec,
      peakInWindow: peak,
      ceilingInWindow: allowed,
      over: peak > allowed,
    });
  }
  return out;
}

// ---------- hues ----------

function sectionHues(
  colourCues: Extracted['colourCues'],
  sections: readonly SyncScoreSection[],
  duration: number
): SectionHues[] {
  const list = sections.length > 0 ? [...sections].sort((a, b) => a.startTime - b.startTime) : [{ startTime: 0, endTime: duration, label: 'song' }];
  return list.map((s, index) => {
    const buckets = new Set<number>();
    let white = false;
    let cues = 0;
    for (const c of colourCues) {
      if (c.time < s.startTime || c.time >= s.endTime) continue;
      cues++;
      if (c.fullSpectrum) for (let b = 0; b < 8; b++) buckets.add(b);
      for (const colour of [...(c.colour ? [c.colour] : []), ...c.extra]) {
        const b = hueBucket(colour);
        if (b === 'white') white = true;
        else buckets.add(b);
      }
    }
    return { index, label: s.label ?? s.sectionType ?? `section ${index + 1}`, startTime: s.startTime, endTime: s.endTime, cues, hues: buckets.size, white };
  });
}

// ---------- the score ----------

/** Score a generated show against the song's onsets (see the file header for every definition). */
export function scoreShowSync(input: SyncScoreInput): SyncScoreResult {
  const options = input.options ?? {};
  const duration = Math.max(0, input.duration);
  const tolerance = options.toleranceSec ?? 0.06;
  const lightsById = new Map(input.lights.map(l => [l.id, l]));
  // the cues that count: lights in the show, fired inside the song (filtered once, every count below reads this list)
  const cues = input.cues.filter(cue => {
    const light = lightsById.get(cue.lightId);
    return (!light || isInShow(light)) && cue.startTime >= 0 && cue.startTime < duration;
  });
  const extracted = extractLightChanges(cues, input.lights, duration, options);
  const onsets = input.onsets.filter(o => o.time >= 0 && o.time < duration);
  const beats = (input.beats ?? []).filter(b => b >= 0 && b < duration);

  const dark = allDarkSpans(extracted.litSpans, duration, options.restMinSec ?? 1.5);
  const restBlocks = options.restBlocks ? [...options.restBlocks] : dark.spans;
  const onsetLike = extracted.changes.filter(c => isOnsetLike(c.kind));
  const align = alignmentAgainstBaseline(
    { changes: onsetLike, onsets, beats, duration, rests: restBlocks },
    options.baselineShuffles ?? 100,
    options.seed ?? 1
  );

  const moments = showMoments(extracted.changes.map(c => c.time), options.momentMergeSec ?? 0.05);
  const burst = burstiness(moments, duration, options.burstWindowSec ?? 0.5);
  const gaps = changeFreeGaps(
    [...moments.map(t => ({ start: t, end: t })), ...extracted.animatedSpans],
    duration,
    options.minGapSec ?? 0.4
  );
  const hues = sectionHues(extracted.colourCues, input.sections ?? [], duration);
  const transports = transportCalls(cues, lightsById, duration);

  const liveness = 1 - Math.min(1, gaps.share / DEAD_AIR_LIMIT);
  const contrast = Math.min(1, burst.cv / BURSTINESS_TARGET_CV);
  const overCount = transports.filter(t => t.over).length;
  const ceilingPenalty = Math.min(CEILING_PENALTY_MAX, overCount * CEILING_PENALTY_EACH);
  const raw =
    100 * (WEIGHTS.hit * align.hit.liftNorm + WEIGHTS.precision * align.precision.liftNorm + WEIGHTS.liveness * liveness + WEIGHTS.contrast * contrast) -
    ceilingPenalty;
  const reactivity = duration <= 0 || extracted.changes.length === 0 ? 0 : Math.max(0, Math.min(100, Math.round(raw)));

  // lights (in the show, with at least one change) whose window is wider than the tolerance
  const lightsWithAllowance = new Set(extracted.changes.filter(c => c.halfWidth > tolerance + EPS).map(c => c.lightId));
  const maxHalfWidthSec = extracted.changes.reduce((m, c) => Math.max(m, c.halfWidth), tolerance);

  const result: SyncScoreResult = {
    tolerance: { toleranceSec: tolerance, latencyAllowedLights: lightsWithAllowance.size, maxHalfWidthSec },
    counts: {
      cues: cues.length,
      changes: extracted.changes.length,
      onsetLikeChanges: onsetLike.length,
      onsets: onsets.length,
      onsetsScored: align.scored,
      onsetsIgnoredInRest: onsets.length - align.scored,
      restBlocks,
    },
    hit: align.hit,
    precision: align.precision,
    burstiness: { cv: burst.cv, windows: burst.windows, meanMomentsPerWindow: burst.meanMomentsPerWindow, moments: moments.length },
    gaps: { darkGapShare: gaps.share, darkGapPct: gaps.share * 100, longestGapSec: gaps.longest, gapCount: gaps.count, allDarkShare: dark.share },
    hues: { sections: hues, max: hues.reduce((m, h) => Math.max(m, h.hues), 0), mean: mean(hues.filter(h => h.cues > 0).map(h => h.hues)) },
    transports,
    reactivity,
    components: { hitLiftNorm: align.hit.liftNorm, precisionLiftNorm: align.precision.liftNorm, liveness, contrast, ceilingPenalty },
    verdicts: [],
  };
  result.verdicts = buildVerdicts(result);
  return result;
}

// ---------- plain-language output ----------

const MAX_COMFORTABLE_HUES = 4;

function liftWord(m: AlignmentMetric): string {
  if (m.lift >= 0.25) return 'well above chance';
  if (m.lift >= 0.1) return 'above chance';
  if (m.lift > 0.03) return 'barely above chance';
  return 'no better than chance';
}

/** The busiest light against its ceiling in the ceiling's own window: "9.0/s of 20.0/s" or "10 per 60 s of 10 per 60 s". */
export function describeBusiest(t: TransportCalls): string {
  return t.windowSec === 1
    ? `${t.peakPerLightPerSec.toFixed(1)}/s of ${t.ceilingPerLightPerSec.toFixed(1)}/s`
    : `${t.peakInWindow} per ${t.windowSec} s of ${t.ceilingInWindow} per ${t.windowSec} s`;
}

/** Short sentences a person can act on. The first is the overall verdict. */
export function buildVerdicts(r: SyncScoreResult): string[] {
  const ms = Math.round(r.tolerance.toleranceSec * 1000);
  const lines: string[] = [];
  lines.push(
    r.reactivity >= 70
      ? `Reactivity ${r.reactivity}/100: the lights are locked to the music.`
      : r.reactivity >= 40
        ? `Reactivity ${r.reactivity}/100: the lights follow the music in part.`
        : `Reactivity ${r.reactivity}/100: the lights are mostly not tied to the music.`
  );
  if (r.counts.onsetsScored > 0 && r.hit.baseline >= 0.9) {
    lines.push(`Chance alone would hit ${pct(r.hit.baseline)} of the onsets with this many changes in a ±${ms} ms window, so the hit rate says nothing about sync; use a shorter window or fewer changes.`);
  } else if (r.counts.onsetsScored === 0) {
    lines.push('There were no onsets to judge (none in the song, or all inside rests), so the hit rate and its lift are 0.');
  } else {
    lines.push(
      `${pct(r.hit.rate)} of the music's hits (strength-weighted) get a light change within ${ms} ms${r.tolerance.latencyAllowedLights > 0 ? ` (up to ${Math.round(r.tolerance.maxHalfWidthSec * 1000)} ms for lights with a latency allowance)` : ''}; shifted-onset chance is ${pct(r.hit.baseline)}, so the lift is ${r.hit.lift >= 0 ? '+' : ''}${(r.hit.lift * 100).toFixed(0)} points: ${liftWord(r.hit)}.`
    );
  }
  lines.push(
    r.counts.onsetLikeChanges === 0
      ? 'No light change at all, so precision is 0.'
      : `${pct(r.precision.rate)} of light changes land on an onset or beat (chance ${pct(r.precision.baseline)}, lift ${r.precision.lift >= 0 ? '+' : ''}${(r.precision.lift * 100).toFixed(0)} points): ${liftWord(r.precision)}.`
  );
  if (r.gaps.darkGapShare > 0.35) lines.push(`${pct(r.gaps.darkGapShare)} of the song has no light changing for 0.4 s or longer (longest ${r.gaps.longestGapSec.toFixed(1)} s): it reads as dead air.`);
  else if (r.gaps.darkGapShare < 0.05 && r.counts.cues > 0) lines.push('There is almost no stillness (under 5% in gaps of 0.4 s or more), so nothing stands out as a rest.');
  if (r.burstiness.cv < 0.5 && r.counts.changes > 0) lines.push(`Changes arrive at an even pace (burstiness ${r.burstiness.cv.toFixed(2)}): it reads as a metronome rather than clusters and holds.`);
  const crowded = r.hues.sections.filter(s => s.hues > MAX_COMFORTABLE_HUES);
  if (crowded.length > 0) lines.push(`${crowded.length} section${crowded.length === 1 ? '' : 's'} use more than ${MAX_COMFORTABLE_HUES} hues (most: ${r.hues.max}); a handful reads as planned, more reads as random.`);
  for (const t of r.transports.filter(x => x.over)) {
    lines.push(`${t.transport}: one light peaks at ${describeBusiest(t)}.`);
  }
  return lines;
}

/** A compact, printable report (the runner and the reference tool print the same shape). */
export function formatSyncScore(r: SyncScoreResult): string[] {
  const ms = Math.round(r.tolerance.toleranceSec * 1000);
  const lines = [
    `reactivity ${r.reactivity}/100  (hit lift ${r.components.hitLiftNorm.toFixed(2)}, precision lift ${r.components.precisionLiftNorm.toFixed(2)}, liveness ${r.components.liveness.toFixed(2)}, contrast ${r.components.contrast.toFixed(2)}, ceiling penalty ${r.components.ceilingPenalty})`,
    `window +/-${ms} ms${r.tolerance.latencyAllowedLights > 0 ? ` (+ latency allowance on ${r.tolerance.latencyAllowedLights} light(s), widest ${Math.round(r.tolerance.maxHalfWidthSec * 1000)} ms)` : ''}; ${r.counts.cues} cues, ${r.counts.changes} changes (${r.counts.onsetLikeChanges} onset-like); ${r.counts.onsetsScored}/${r.counts.onsets} onsets scored (${r.counts.onsetsIgnoredInRest} in ${r.counts.restBlocks.length} rest block(s))`,
    `hit rate ${pct(r.hit.rate)} (unweighted ${pct(r.hit.unweightedRate)}), baseline ${pct(r.hit.baseline)}, lift ${(r.hit.lift * 100).toFixed(1)} pp`,
    `precision ${pct(r.precision.rate)}, baseline ${pct(r.precision.baseline)}, lift ${(r.precision.lift * 100).toFixed(1)} pp`,
    `burstiness CV ${r.burstiness.cv.toFixed(2)} (${r.burstiness.moments} moments, ${r.burstiness.meanMomentsPerWindow.toFixed(2)} per 0.5 s)`,
    `dark gaps ${r.gaps.darkGapPct.toFixed(1)}% of the song (${r.gaps.gapCount} gaps, longest ${r.gaps.longestGapSec.toFixed(1)} s); all lights dark ${(r.gaps.allDarkShare * 100).toFixed(1)}%`,
    `hues per section: max ${r.hues.max}, mean ${r.hues.mean.toFixed(1)} (${r.hues.sections.map(s => s.hues).join(' ')})`,
    ...r.transports.map(t => `calls ${t.transport}: ${t.calls} on ${t.lights} light(s), ${t.callsPerSec.toFixed(2)}/s total, busiest light ${describeBusiest(t)}${t.over ? ' OVER' : ''}`),
  ];
  return lines;
}

/** Round every number in a result for stable printing or snapshots. */
export function roundResult<T>(value: T, digits = 3): T {
  return JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === 'number' ? round(v, digits) : v)));
}
