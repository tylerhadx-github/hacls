/**
 * Note chase: inside a user-marked time range, step ONE light per note across the local-LAN lights from
 * left to right (right to left for 'down'), wrapping around when there are more notes than lights.
 *
 * It runs after the base show has been generated, thinned and rate-limited. The base effects of the chase
 * lights are trimmed out of the marker range and the chase cues are added on top, so density thinning and
 * the transport limiter never see (and so can never remove) a chase cue. Pure functions, no store access.
 */
import type { AudioOnset, Effect, Light, TimelinePoint } from '../types/models';
import { EffectType, getTransportType } from '../types/models';
import { classifyLights } from './lightRoles';
import type { TimingMark } from './timingImport';

export type ChaseDirection = 'up' | 'down';

export interface NoteChaseMarker {
  id: string;
  /** Seconds. */
  startTime: number;
  endTime: number;
  /** 'up' runs left to right, 'down' right to left. */
  direction: ChaseDirection;
}

export const NOTE_CHASE = {
  maxMarkers: 64,
  /** Shortest marker the UI and loader accept, seconds. */
  minLength: 0.2,
  /** The lit light holds until the next note, but never longer than this (seconds). */
  maxLit: 0.4,
  /** Notes closer together than this collapse into one (chords, detector double hits). */
  minNoteGap: 0.1,
  litBrightness: 100,
  /** At least 15: the single-script export drops cues below 15% brightness as insignificant. */
  dimBrightness: 15,
  /** Gaps shorter than this get no dim cue of their own. */
  minDimHold: 0.05
} as const;

export type ChaseNoteSource = 'imported' | 'onsets' | 'beats' | 'none';

export interface ChaseSources {
  timingMarks?: TimingMark[];
  onsets?: AudioOnset[];
  timeline?: TimelinePoint[];
}

export interface ChaseMarkerReport {
  markerId: string;
  startTime: number;
  endTime: number;
  direction: ChaseDirection;
  source: ChaseNoteSource;
  /** Notes stepped (after collapsing near-simultaneous ones). */
  notes: number;
  /** Local-LAN lights taking part, in the order they are stepped. */
  lightIds: string[];
  /** Effects added for this marker (lit and dim cues). */
  cues: number;
}

export interface NoteChaseResult {
  effects: Effect[];
  reports: ChaseMarkerReport[];
}

const EPSILON = 1e-6;
const round3 = (value: number): number => Math.round(value * 1000) / 1000;

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/**
 * Validate untrusted marker data (saved shows, imported files, UI input). Known fields only, bounded count,
 * ordered by start time, overlapping markers trimmed so each moment belongs to one marker.
 * When `duration` is given, markers are limited to the song.
 */
export function sanitizeChaseMarkers(value: unknown, duration?: number): NoteChaseMarker[] {
  if (!Array.isArray(value)) return [];
  const limit = isFiniteNumber(duration) && duration > 0 ? duration : 6 * 3600;
  const seen = new Set<string>();
  const markers: NoteChaseMarker[] = [];
  value.slice(0, NOTE_CHASE.maxMarkers * 2).forEach((item, index) => {
    if (!item || typeof item !== 'object') return;
    const raw = item as Record<string, unknown>;
    if (!isFiniteNumber(raw.startTime) || !isFiniteNumber(raw.endTime)) return;
    const startTime = Math.max(0, raw.startTime);
    const endTime = Math.min(limit, raw.endTime);
    if (endTime - startTime < NOTE_CHASE.minLength - EPSILON) return;
    let id = typeof raw.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(raw.id) ? raw.id : `chase_${index}`;
    while (seen.has(id)) id = `${id}_x`;
    seen.add(id);
    markers.push({
      id,
      startTime: round3(startTime),
      endTime: round3(endTime),
      direction: raw.direction === 'down' ? 'down' : 'up'
    });
  });
  markers.sort((a, b) => a.startTime - b.startTime);

  const result: NoteChaseMarker[] = [];
  for (const marker of markers) {
    const previous = result[result.length - 1];
    const startTime = previous ? Math.max(marker.startTime, previous.endTime) : marker.startTime;
    if (marker.endTime - startTime < NOTE_CHASE.minLength - EPSILON) continue;
    result.push({ ...marker, startTime });
    if (result.length >= NOTE_CHASE.maxMarkers) break;
  }
  return result;
}

/**
 * Check a marker the user is adding or editing. Returns a user-facing message, or null when it is acceptable.
 * `others` are the other markers (without the one being edited); `duration` is the song length (0 = unknown).
 */
export function validateChaseMarker(
  candidate: { startTime: number; endTime: number },
  others: NoteChaseMarker[],
  duration: number
): string | null {
  const { startTime, endTime } = candidate;
  if (!isFiniteNumber(startTime) || !isFiniteNumber(endTime)) return 'Enter a start and an end time in seconds.';
  if (startTime < 0) return 'The start time cannot be before 0.';
  if (endTime - startTime < NOTE_CHASE.minLength - EPSILON) return `A marker must be at least ${NOTE_CHASE.minLength} s long.`;
  if (duration > 0 && endTime > duration + EPSILON) return `The marker ends after the song (${duration.toFixed(1)} s).`;
  if (others.some(other => startTime < other.endTime - EPSILON && endTime > other.startTime + EPSILON)) {
    return 'That range overlaps another marker.';
  }
  return null;
}

const DEFAULT_ACCENT = { r: 255, g: 180, b: 40 };

/** Accent colour for the lit light: the last colour of the theme palette (amber for Scene Choreography). */
export const chaseAccent = (palette: Array<{ r: number; g: number; b: number }>): { r: number; g: number; b: number } =>
  palette.length > 0 ? { ...palette[palette.length - 1] } : { ...DEFAULT_ACCENT };

/** Collapse notes closer than `minNoteGap` (keeps the first), sorted ascending. */
const collapseNotes = (times: number[]): number[] => {
  const sorted = [...times].sort((a, b) => a - b);
  const kept: number[] = [];
  for (const time of sorted) {
    if (kept.length === 0 || time - kept[kept.length - 1] >= NOTE_CHASE.minNoteGap - EPSILON) kept.push(time);
  }
  return kept;
};

/**
 * Note times inside a marker. Imported timing wins when it has notes inside the marker, else the analyzer's
 * onsets, else the timeline beat flags. A note must start at least 0.05 s before the marker ends.
 */
export function pickChaseNotes(marker: NoteChaseMarker, sources: ChaseSources): { source: ChaseNoteSource; times: number[] } {
  const latest = marker.endTime - NOTE_CHASE.minDimHold;
  const within = (time: number) => isFiniteNumber(time) && time >= marker.startTime && time < latest;
  const candidates: Array<[ChaseNoteSource, number[]]> = [
    ['imported', (sources.timingMarks ?? []).map(m => m.time).filter(within)],
    ['onsets', (sources.onsets ?? []).map(o => o.time).filter(within)],
    ['beats', (sources.timeline ?? []).filter(p => p.beat).map(p => p.time).filter(within)]
  ];
  for (const [source, times] of candidates) {
    const notes = collapseNotes(times);
    if (notes.length > 0) return { source, times: notes };
  }
  return { source: 'none', times: [] };
}

/** Local-LAN lights ordered left to right (reversed for 'down'). Cloud and relay lights are never used. */
export function chaseLightOrder(lights: Light[], direction: ChaseDirection): Light[] {
  const lan = new Set(lights.filter(light => getTransportType(light) === 'local_lan').map(light => light.id));
  const ordered = classifyLights(lights)
    .filter(role => lan.has(role.light.id))
    .sort((a, b) => a.order - b.order)
    .map(role => role.light);
  return direction === 'down' ? ordered.reverse() : ordered;
}

type NewEffect = Omit<Effect, 'id'>;

/** The lit and dim cues for one marker. */
function buildMarkerCues(
  marker: NoteChaseMarker,
  order: Light[],
  notes: number[],
  accent: { r: number; g: number; b: number }
): NewEffect[] {
  const cues: NewEffect[] = [];
  const cue = (light: Light, start: number, end: number, brightness: number) =>
    cues.push({
      lightId: light.id,
      startTime: round3(start),
      endTime: round3(end),
      type: EffectType.Color,
      parameters: { color: { ...accent }, brightness, noteChase: true }
    });

  const byLight = order.map(() => [] as Array<{ time: number; hold: number }>);
  notes.forEach((time, i) => {
    const next = notes[i + 1] ?? marker.endTime;
    byLight[i % order.length].push({ time, hold: Math.min(NOTE_CHASE.maxLit, next - time) });
  });

  order.forEach((light, index) => {
    let cursor = marker.startTime;
    for (const note of byLight[index]) {
      if (note.time - cursor >= NOTE_CHASE.minDimHold - EPSILON) cue(light, cursor, note.time, NOTE_CHASE.dimBrightness);
      cue(light, note.time, note.time + note.hold, NOTE_CHASE.litBrightness);
      cursor = note.time + note.hold;
    }
    if (marker.endTime - cursor >= NOTE_CHASE.minDimHold - EPSILON) cue(light, cursor, marker.endTime, NOTE_CHASE.dimBrightness);
  });
  return cues;
}

/** Cut `[start, end)` out of the given effects, keeping the head and, when the effect runs on, the tail. */
function cutRange(effects: Effect[], lightIds: Set<string>, start: number, end: number, newId: () => string): Effect[] {
  const result: Effect[] = [];
  for (const effect of effects) {
    if (!lightIds.has(effect.lightId) || effect.endTime <= start + EPSILON || effect.startTime >= end - EPSILON) {
      result.push(effect);
      continue;
    }
    if (effect.startTime < start - EPSILON) result.push({ ...effect, endTime: start });
    if (effect.endTime > end + EPSILON) {
      result.push({ ...effect, id: newId(), startTime: end, parameters: { ...effect.parameters } });
    }
  }
  return result;
}

export interface NoteChaseInput extends ChaseSources {
  markers: NoteChaseMarker[];
  lights: Light[];
  /** Colour of the lit light (and of the dim ones at 15%). */
  accent: { r: number; g: number; b: number };
  /** Makes unique ids for the effects created here. */
  newId: () => string;
}

/**
 * Add note-chase cues to a finished set of effects. `base` is not mutated.
 * A marker that has no notes (no imported timing, onsets or beats inside it) is skipped and leaves the base look alone.
 */
export function applyNoteChase(base: Effect[], input: NoteChaseInput): NoteChaseResult {
  const markers = sanitizeChaseMarkers(input.markers);
  const reports: ChaseMarkerReport[] = [];
  let effects = base;
  const added: Effect[] = [];

  for (const marker of markers) {
    const order = chaseLightOrder(input.lights, marker.direction);
    const { source, times } = pickChaseNotes(marker, input);
    const report: ChaseMarkerReport = {
      markerId: marker.id,
      startTime: marker.startTime,
      endTime: marker.endTime,
      direction: marker.direction,
      source: order.length === 0 ? 'none' : source,
      notes: order.length === 0 ? 0 : times.length,
      lightIds: order.map(light => light.id),
      cues: 0
    };
    reports.push(report);
    if (order.length === 0 || times.length === 0) continue;

    effects = cutRange(effects, new Set(order.map(light => light.id)), marker.startTime, marker.endTime, input.newId);
    const cues = buildMarkerCues(marker, order, times, input.accent);
    report.cues = cues.length;
    for (const cue of cues) added.push({ ...cue, id: input.newId() });
  }

  return { effects: [...effects, ...added].sort((a, b) => a.startTime - b.startTime), reports };
}
