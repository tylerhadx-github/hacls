import type { TimelinePoint } from '../types/models';

export interface ShowSection {
  startTime: number;
  endTime: number;
  sectionType: string;
  /** Sections that sound alike share a group; the show gives them the same look. */
  groupId?: number;
  /** Plain-language name such as "Intro", "Verse A", "Chorus", "Bridge", "Outro". */
  label?: string;
  /** This section came from splitting a long stretch into musical phrases (not saved with the show). */
  phraseSplit?: boolean;
}

export const SHOW_SECTION_TYPES = ['intro', 'verse', 'chorus', 'bridge', 'outro', 'unknown'] as const;
/** Shortest section the user can add or keep. */
export const MIN_SHOW_SECTION_SECONDS = 1;
const MAX_SHOW_SECTIONS = 200;

/**
 * Validate a user-edited section list (from a saved show or file): known types, finite times inside the song,
 * sorted, no overlaps. Returns an empty list when nothing usable remains.
 */
export function sanitizeShowSections(value: unknown, duration: number): ShowSection[] {
  if (!Array.isArray(value) || !(duration > 0)) return [];
  const sections: ShowSection[] = [];
  for (const item of value.slice(0, MAX_SHOW_SECTIONS)) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as Record<string, unknown>;
    if (typeof raw.startTime !== 'number' || typeof raw.endTime !== 'number') continue;
    if (!Number.isFinite(raw.startTime) || !Number.isFinite(raw.endTime)) continue;
    const section: ShowSection = {
      startTime: Math.max(0, Math.min(duration, raw.startTime)),
      endTime: Math.max(0, Math.min(duration, raw.endTime)),
      sectionType: (SHOW_SECTION_TYPES as readonly unknown[]).includes(raw.sectionType) ? (raw.sectionType as string) : 'unknown'
    };
    if (typeof raw.label === 'string' && raw.label.trim()) section.label = raw.label.trim().slice(0, 60);
    if (typeof raw.groupId === 'number' && Number.isInteger(raw.groupId) && raw.groupId >= 0) section.groupId = raw.groupId;
    sections.push(section);
  }
  sections.sort((a, b) => a.startTime - b.startTime);
  const result: ShowSection[] = [];
  for (const section of sections) {
    const previous = result[result.length - 1];
    if (previous && section.startTime < previous.endTime) section.startTime = previous.endTime;
    if (section.endTime - section.startTime >= MIN_SHOW_SECTION_SECONDS / 2) result.push(section);
  }
  return result;
}

const SIMILARITY_DISTANCE = 0.16;

/** Mean level, band balance, and note density of a stretch of the song, each scaled 0-1. */
function sectionFeatures(timeline: TimelinePoint[], section: ShowSection, scale: number[]): number[] {
  const points = timeline.filter(p => p.time >= section.startTime && p.time < section.endTime);
  if (points.length === 0) return [0, 0, 0, 0, 0];
  const mean = (pick: (p: TimelinePoint) => number) => points.reduce((sum, p) => sum + pick(p), 0) / points.length;
  const seconds = Math.max(1, section.endTime - section.startTime);
  const raw = [
    mean(p => p.volume),
    mean(p => p.bass),
    mean(p => p.mid),
    mean(p => p.high),
    points.filter(p => p.beat).length / seconds
  ];
  return raw.map((value, i) => (scale[i] > 0 ? value / scale[i] : 0));
}

/**
 * Find sections that repeat and name them. Sections within SIMILARITY_DISTANCE of an earlier one (and of a similar
 * length) join its group, so a repeated chorus gets the same look every time. The loudest repeating group is the
 * chorus, other repeating groups are verses, lone sections in the middle are bridges.
 */
export function labelSections(timeline: TimelinePoint[], sections: ShowSection[]): ShowSection[] {
  if (sections.length === 0) return sections;
  const scale = [0, 0, 0, 0, 0];
  const rawFeatures = sections.map(section => sectionFeatures(timeline, section, [1, 1, 1, 1, 1]));
  rawFeatures.forEach(f => f.forEach((v, i) => { scale[i] = Math.max(scale[i], v); }));
  const features = rawFeatures.map(f => f.map((v, i) => (scale[i] > 0 ? v / scale[i] : 0)));

  const groups: Array<{ members: number[]; centre: number[] }> = [];
  const groupOf: number[] = [];
  sections.forEach((section, index) => {
    const length = section.endTime - section.startTime;
    let best = -1;
    let bestDistance = SIMILARITY_DISTANCE;
    groups.forEach((group, g) => {
      const first = sections[group.members[0]];
      const ratio = length / Math.max(0.1, first.endTime - first.startTime);
      if (ratio < 0.5 || ratio > 2) return;
      const distance = Math.sqrt(group.centre.reduce((sum, c, i) => sum + (c - features[index][i]) ** 2, 0) / group.centre.length);
      if (distance < bestDistance) {
        best = g;
        bestDistance = distance;
      }
    });
    if (best === -1) {
      groups.push({ members: [index], centre: [...features[index]] });
      groupOf[index] = groups.length - 1;
    } else {
      const group = groups[best];
      group.members.push(index);
      group.centre = group.centre.map((c, i) => (c * (group.members.length - 1) + features[index][i]) / group.members.length);
      groupOf[index] = best;
    }
  });

  const level = (g: number) => groups[g].centre[0];
  const repeating = groups.map((group, g) => ({ g, count: group.members.length })).filter(x => x.count >= 2).sort((a, b) => level(b.g) - level(a.g));
  const chorusGroup = repeating.length > 0 ? repeating[0].g : -1;
  const verseLetters = new Map<number, string>();
  let nextLetter = 0;

  return sections.map((section, index) => {
    const g = groupOf[index];
    const isFirst = index === 0;
    const isLast = index === sections.length - 1;
    let label: string;
    let sectionType: string;
    if (isFirst && groups[g].members.length === 1) {
      label = 'Intro';
      sectionType = 'intro';
    } else if (isLast && groups[g].members.length === 1) {
      label = 'Outro';
      sectionType = 'outro';
    } else if (g === chorusGroup) {
      label = 'Chorus';
      sectionType = 'chorus';
    } else if (groups[g].members.length >= 2) {
      if (!verseLetters.has(g)) verseLetters.set(g, String.fromCharCode(65 + nextLetter++));
      label = `Verse ${verseLetters.get(g)}`;
      sectionType = 'verse';
    } else {
      label = 'Bridge';
      sectionType = 'bridge';
    }
    return { ...section, groupId: g, label, sectionType };
  });
}

const WINDOW_SECONDS = 2;
const LOOKAROUND_WINDOWS = 4; // compare the 8 s before and after each point
const MIN_SECTION_SECONDS = 10;
const NOVELTY_THRESHOLD = 0.18;

/** True when the sections tile the song without overlapping, so a show can be built from them. */
export function sectionsAreUsable(sections: ShowSection[], duration: number): boolean {
  if (sections.length === 0) return false;
  const sorted = [...sections].sort((a, b) => a.startTime - b.startTime);
  let overlap = 0;
  for (let i = 1; i < sorted.length; i++) {
    overlap += Math.max(0, sorted[i - 1].endTime - sorted[i].startTime);
  }
  // Tolerate a little rounding; a pile of repeated-window groups overlaps by many times the song length.
  return overlap <= Math.max(1, duration * 0.02);
}

/**
 * Split a song into sections by where its loudness and brightness change, not by which windows sound alike.
 * Returns contiguous sections covering the whole song.
 */
export function deriveSections(timeline: TimelinePoint[], duration: number): ShowSection[] {
  if (timeline.length === 0 || duration <= 0) return [];

  const windowCount = Math.max(1, Math.ceil(duration / WINDOW_SECONDS));
  const sums = new Array<number>(windowCount).fill(0);
  const counts = new Array<number>(windowCount).fill(0);
  for (const point of timeline) {
    const index = Math.min(windowCount - 1, Math.floor(point.time / WINDOW_SECONDS));
    sums[index] += point.volume + (point.mid + point.high) * 0.25;
    counts[index] += 1;
  }
  const level = sums.map((sum, i) => (counts[i] > 0 ? sum / counts[i] : 0));
  const top = Math.max(1e-6, ...level);

  const meanOf = (from: number, to: number) => {
    const lo = Math.max(0, from);
    const hi = Math.min(windowCount, to);
    if (hi <= lo) return 0;
    let total = 0;
    for (let i = lo; i < hi; i++) total += level[i];
    return total / (hi - lo);
  };

  const novelty = level.map((_, i) => Math.abs(meanOf(i, i + LOOKAROUND_WINDOWS) - meanOf(i - LOOKAROUND_WINDOWS, i)) / top);

  const boundaries: number[] = [0];
  for (let i = 1; i < windowCount - 1; i++) {
    const isPeak = novelty[i] >= novelty[i - 1] && novelty[i] > novelty[i + 1];
    if (!isPeak || novelty[i] < NOVELTY_THRESHOLD) continue;
    const time = i * WINDOW_SECONDS;
    const last = boundaries[boundaries.length - 1];
    if (time - last >= MIN_SECTION_SECONDS) {
      boundaries.push(time);
    } else if (novelty[i] > novelty[Math.round(last / WINDOW_SECONDS)] && boundaries.length > 1) {
      boundaries[boundaries.length - 1] = time; // a stronger change nearby wins
    }
  }
  boundaries.push(duration);

  // fold a short tail into the section before it
  const edges: number[] = [boundaries[0]];
  for (let i = 1; i < boundaries.length; i++) {
    const isLast = i === boundaries.length - 1;
    if (isLast && boundaries[i] - edges[edges.length - 1] < MIN_SECTION_SECONDS && edges.length > 1) {
      edges[edges.length - 1] = boundaries[i];
    } else {
      edges.push(boundaries[i]);
    }
  }

  const sections: ShowSection[] = [];
  for (let i = 0; i < edges.length - 1; i++) {
    sections.push({
      startTime: edges[i],
      endTime: edges[i + 1],
      sectionType: i === 0 ? 'intro' : i === edges.length - 2 ? 'outro' : 'verse'
    });
  }
  return sections;
}

/** Beat times from the analysis, or an even grid from the BPM when the analysis found few beats. */
export function beatGrid(timeline: TimelinePoint[], bpm: number, duration: number): number[] {
  const detected = timeline.filter(p => p.beat).map(p => p.time);
  const step = 60 / (bpm > 0 ? bpm : 120);
  const beats: number[] = [];
  const source = detected.length >= duration / (step * 3) ? detected : null;
  if (source) {
    for (const time of source) {
      if (beats.length === 0 || time - beats[beats.length - 1] >= step * 0.6) beats.push(time);
    }
    return beats;
  }
  for (let t = 0; t < duration; t += step) beats.push(t);
  return beats;
}

/** Bars per musical phrase, the unit a flat song is split into. */
export const PHRASE_BARS = 8;
const BEATS_PER_BAR = 4;
/** A song at least this long gets structure imposed when it has too few sections. */
export const STRUCTURE_MIN_SONG_SECONDS = 60;
export const STRUCTURE_MIN_SECTIONS = 3;
/** A section longer than this share of the song (and longer than LONG_SECTION_SECONDS) is split into phrases. */
const LONG_SECTION_FRACTION = 0.4;
const LONG_SECTION_SECONDS = 40;

const nearestBeat = (beats: number[], time: number): number => {
  let lo = 0;
  let hi = beats.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (beats[mid] < time) lo = mid + 1;
    else hi = mid;
  }
  const after = beats[lo];
  const before = beats[Math.max(0, lo - 1)];
  return Math.abs(before - time) <= Math.abs(after - time) ? before : after;
};

/** Cut one section into phrases of `phraseSeconds`, each edge snapped to the nearest beat. A short tail joins the last phrase. */
function splitIntoPhrases(section: ShowSection, phraseSeconds: number, beats: number[]): ShowSection[] {
  const edges = [section.startTime];
  for (let k = 1; section.startTime + k * phraseSeconds < section.endTime - phraseSeconds * 0.5; k++) {
    const target = section.startTime + k * phraseSeconds;
    const edge = beats.length > 0 ? nearestBeat(beats, target) : target;
    const previous = edges[edges.length - 1];
    if (edge - previous >= phraseSeconds * 0.5 && section.endTime - edge >= phraseSeconds * 0.5) edges.push(edge);
  }
  edges.push(section.endTime);
  if (edges.length <= 2) return [section];
  const pieces: ShowSection[] = [];
  for (let i = 0; i < edges.length - 1; i++) {
    pieces.push({ startTime: edges[i], endTime: edges[i + 1], sectionType: 'verse', phraseSplit: true });
  }
  return pieces;
}

/**
 * Give a flat song structure. When a song longer than STRUCTURE_MIN_SONG_SECONDS has fewer than
 * STRUCTURE_MIN_SECTIONS sections, or a section is longer than about 40% of the song (and 40 s), the long stretches
 * are cut into 8-bar phrases (length from the BPM, edges snapped to the nearest beat). `labelSections` then groups
 * similar phrases so a repeat looks identical. Sections that are already sensible are returned untouched.
 * Pure and deterministic. Phrase pieces carry `phraseSplit: true` so the UI can say so.
 */
export function splitSectionsByPhrase(sections: ShowSection[], timeline: TimelinePoint[], bpm: number, duration: number): ShowSection[] {
  if (sections.length === 0 || !(duration > STRUCTURE_MIN_SONG_SECONDS) || !(bpm > 0)) return sections;
  const tooFew = sections.length < STRUCTURE_MIN_SECTIONS;
  const isLong = (s: ShowSection) => {
    const length = s.endTime - s.startTime;
    return length > duration * LONG_SECTION_FRACTION && length > LONG_SECTION_SECONDS;
  };
  if (!tooFew && !sections.some(isLong)) return sections;

  const beats = beatGrid(timeline, bpm, duration);
  const splitWith = (bars: number): ShowSection[] => {
    const phraseSeconds = (bars * BEATS_PER_BAR * 60) / bpm;
    // too few sections: any section holding two phrases is cut; otherwise only the long ones
    const shouldSplit = (s: ShowSection) => (tooFew ? s.endTime - s.startTime >= phraseSeconds * 1.5 : isLong(s));
    return sections.flatMap(s => (shouldSplit(s) ? splitIntoPhrases(s, phraseSeconds, beats) : [s]));
  };

  // Prefer whole 8-bar phrases; a slow song with short sections falls back to 4 and then 2 bars until there are enough.
  let result = splitWith(PHRASE_BARS);
  for (const bars of [PHRASE_BARS / 2, PHRASE_BARS / 4]) {
    if (result.length >= STRUCTURE_MIN_SECTIONS || !tooFew) break;
    result = splitWith(bars);
  }
  return result;
}
