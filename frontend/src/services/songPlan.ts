/**
 * Song Plan: contiguous labeled regions + energy arc (tiers + peak markers).
 * Source of truth for Generate Show structure — same skeleton pros keep in xLights.
 */
import type { TimelinePoint } from '../types/models';
import {
  deriveSections,
  labelSections,
  sectionsAreUsable,
  splitSectionsByPhrase,
  type ShowSection
} from './songStructure';

export type EnergyTier = 'calm' | 'groove' | 'peak';

export interface EnergyPeak {
  /** Seconds into the song. */
  time: number;
  /** 0–1 relative strength. */
  strength: number;
  kind: 'build' | 'drop' | 'hit';
}

export interface SongPlanSection extends ShowSection {
  energyTier: EnergyTier;
  /** Mean timeline volume in this section, 0–100. */
  meanEnergy: number;
}

export interface SongPlan {
  sections: SongPlanSection[];
  peaks: EnergyPeak[];
  duration: number;
  bpm: number;
}

export interface OnsetLike {
  time: number;
  strength?: number;
}

const WINDOW = 2;
const MIN_PEAK_GAP = 4;
const MAX_PEAKS = 24;

const round3 = (v: number): number => Math.round(v * 1000) / 1000;

export const tierFromNormalizedEnergy = (energy01: number): EnergyTier =>
  energy01 < 0.45 ? 'calm' : energy01 < 0.8 ? 'groove' : 'peak';

/** Clip overlaps and fill gaps so sections tile [0, duration] without holes. */
export function ensureContiguousSections(sections: ShowSection[], duration: number): ShowSection[] {
  if (!(duration > 0)) return [];
  if (sections.length === 0) {
    return [{ startTime: 0, endTime: duration, sectionType: 'unknown', label: 'Song' }];
  }
  const sorted = [...sections]
    .map(s => ({
      ...s,
      startTime: Math.max(0, Math.min(duration, s.startTime)),
      endTime: Math.max(0, Math.min(duration, s.endTime))
    }))
    .filter(s => s.endTime > s.startTime)
    .sort((a, b) => a.startTime - b.startTime || a.endTime - b.endTime);

  const out: ShowSection[] = [];
  for (const section of sorted) {
    const prev = out[out.length - 1];
    if (!prev) {
      out.push({ ...section, startTime: 0, endTime: Math.max(section.endTime, MIN_GAP) });
      continue;
    }
    if (section.startTime < prev.endTime) {
      // Prefer keeping the earlier boundary; start this one at prev.end.
      const start = prev.endTime;
      if (section.endTime - start < 0.25) continue;
      out.push({ ...section, startTime: start });
    } else if (section.startTime > prev.endTime + 0.05) {
      // Fill the gap by extending the previous section (keeps one continuous story).
      prev.endTime = section.startTime;
      out.push({ ...section });
    } else {
      out.push({ ...section, startTime: prev.endTime });
    }
  }
  if (out.length === 0) {
    return [{ startTime: 0, endTime: duration, sectionType: 'unknown', label: 'Song' }];
  }
  out[0].startTime = 0;
  out[out.length - 1].endTime = duration;
  // Drop slivers after clipping.
  return out.filter(s => s.endTime - s.startTime >= 0.25);
}

const MIN_GAP = 0.25;

export function meanSectionVolume(timeline: TimelinePoint[], section: Pick<ShowSection, 'startTime' | 'endTime'>): number {
  const points = timeline.filter(p => p.time >= section.startTime && p.time < section.endTime);
  if (points.length === 0) return 0;
  return points.reduce((sum, p) => sum + p.volume, 0) / points.length;
}

/** Novelty curve over 2 s windows (loudness + brightness), scaled 0–1. */
export function volumeNovelty(timeline: TimelinePoint[], duration: number): number[] {
  if (timeline.length === 0 || !(duration > 0)) return [];
  const windowCount = Math.max(1, Math.ceil(duration / WINDOW));
  const sums = new Array<number>(windowCount).fill(0);
  const counts = new Array<number>(windowCount).fill(0);
  for (const point of timeline) {
    const index = Math.min(windowCount - 1, Math.floor(point.time / WINDOW));
    sums[index] += point.volume + (point.mid + point.high) * 0.25;
    counts[index] += 1;
  }
  const level = sums.map((sum, i) => (counts[i] > 0 ? sum / counts[i] : 0));
  const top = Math.max(1e-6, ...level);
  const look = 4;
  const meanOf = (from: number, to: number) => {
    const lo = Math.max(0, from);
    const hi = Math.min(windowCount, to);
    if (hi <= lo) return 0;
    let total = 0;
    for (let i = lo; i < hi; i++) total += level[i];
    return total / (hi - lo);
  };
  return level.map((_, i) => Math.abs(meanOf(i, i + look) - meanOf(i - look, i)) / top);
}

/**
 * Peak markers from novelty + strong onsets. Builds rise into loud windows; drops when energy falls;
 * hits are sharp onset spikes that are not already a build/drop.
 */
export function detectEnergyPeaks(
  timeline: TimelinePoint[],
  duration: number,
  onsets: readonly OnsetLike[] = []
): EnergyPeak[] {
  const novelty = volumeNovelty(timeline, duration);
  const peaks: EnergyPeak[] = [];
  const push = (peak: EnergyPeak) => {
    const last = peaks[peaks.length - 1];
    if (last && peak.time - last.time < MIN_PEAK_GAP) {
      if (peak.strength > last.strength) peaks[peaks.length - 1] = peak;
      return;
    }
    peaks.push(peak);
  };

  for (let i = 1; i < novelty.length - 1; i++) {
    if (novelty[i] < 0.22) continue;
    if (novelty[i] < novelty[i - 1] || novelty[i] <= novelty[i + 1]) continue;
    const time = round3(i * WINDOW);
    // Rising loudness → build; falling → drop.
    const before = novelty.slice(Math.max(0, i - 3), i).reduce((a, b) => a + b, 0);
    const after = novelty.slice(i + 1, i + 4).reduce((a, b) => a + b, 0);
    const kind: EnergyPeak['kind'] = after < before * 0.7 ? 'drop' : 'build';
    push({ time, strength: Math.min(1, novelty[i]), kind });
  }

  const maxStrength = Math.max(1, ...onsets.map(o => o.strength ?? 0));
  for (const onset of onsets) {
    const strength = (onset.strength ?? 0) / maxStrength;
    if (strength < 0.65) continue;
    if (onset.time < 1 || onset.time > duration - 1) continue;
    push({ time: round3(onset.time), strength, kind: 'hit' });
  }

  return peaks.sort((a, b) => a.time - b.time).slice(0, MAX_PEAKS);
}

export function annotateSectionsWithEnergy(timeline: TimelinePoint[], sections: ShowSection[]): SongPlanSection[] {
  const means = sections.map(s => meanSectionVolume(timeline, s));
  const max = Math.max(1, ...means);
  return sections.map((section, i) => {
    const meanEnergy = round3(means[i]);
    const energyTier = tierFromNormalizedEnergy(meanEnergy / max);
    return { ...section, meanEnergy, energyTier };
  });
}

/**
 * Build the Song Plan used by Generate Show.
 * Prefers usable analyzer sections; otherwise loudness-derived contiguous sections; then phrase-split + labels.
 */
export function buildSongPlan(input: {
  timeline: TimelinePoint[];
  duration: number;
  bpm: number;
  /** Raw analyzer or user-edited sections (may overlap). */
  sections?: ShowSection[];
  onsets?: readonly OnsetLike[];
}): SongPlan {
  const { timeline, duration, bpm, onsets = [] } = input;
  let raw: ShowSection[] = (input.sections ?? [])
    .filter(s => s.endTime > s.startTime)
    .sort((a, b) => a.startTime - b.startTime)
    .map(s => ({
      startTime: s.startTime,
      endTime: s.endTime,
      sectionType: s.sectionType,
      ...(s.label !== undefined ? { label: s.label } : {}),
      ...(s.groupId !== undefined ? { groupId: s.groupId } : {})
    }));

  if (!sectionsAreUsable(raw, duration)) {
    const derived = deriveSections(timeline, duration);
    raw = derived.length > 0 ? derived : [{ startTime: 0, endTime: duration, sectionType: 'unknown' }];
  }

  const phrased = splitSectionsByPhrase(raw, timeline, bpm, duration);
  const labeled = labelSections(timeline, phrased);
  const contiguous = ensureContiguousSections(labeled, duration);
  // Re-label after contiguous so groupIds still reflect similarity on the final spans.
  const finalLabeled = labelSections(timeline, contiguous);
  const sections = annotateSectionsWithEnergy(timeline, ensureContiguousSections(finalLabeled, duration));
  const peaks = detectEnergyPeaks(timeline, duration, onsets);

  return { sections, peaks, duration, bpm };
}

/** One plain sentence per section for Director / UI ("Verse A: calm purple hold"). */
export function formatSongPlanSummary(
  plan: Pick<SongPlan, 'sections'>,
  paletteHint?: string
): string {
  const hint = paletteHint?.trim();
  const parts = plan.sections.slice(0, 8).map(section => {
    const name = section.label || section.sectionType || 'Section';
    const vibe =
      section.energyTier === 'peak' ? 'bright hit' : section.energyTier === 'groove' ? 'moving groove' : 'calm hold';
    return hint ? `${name}: ${vibe}` : `${name}: ${section.energyTier}`;
  });
  const body = parts.join('; ');
  if (plan.sections.length > 8) return `${body}; …`;
  return body;
}

/** Drop energy fields when persisting optional showSections (ShowSection stays the saved shape). */
export function toShowSections(plan: SongPlan): ShowSection[] {
  return plan.sections.map(({ startTime, endTime, sectionType, label, groupId, phraseSplit }) => ({
    startTime,
    endTime,
    sectionType,
    ...(label ? { label } : {}),
    ...(groupId !== undefined ? { groupId } : {}),
    ...(phraseSplit ? { phraseSplit } : {})
  }));
}
