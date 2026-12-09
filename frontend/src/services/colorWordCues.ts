/**
 * Color-word post-pass: when imported lyric words match a short allowlist, flash matching
 * local-LAN RGB lights to that colour. Runs after the base show (any theme) and Note Chase so
 * rate limiters never strip the cues (same pattern as noteChase).
 */
import type { Effect, Light } from '../types/models';
import { EffectType, getTransportType, LightType } from '../types/models';
import type { LyricWord } from './lyricsImport';

export type RGB = { r: number; g: number; b: number };

/** Short allowlist — keep this tiny so false hits stay rare. */
export const COLOR_WORD_MAP: Record<string, RGB> = {
  red: { r: 255, g: 30, b: 30 },
  green: { r: 20, g: 200, b: 60 },
  blue: { r: 40, g: 100, b: 255 },
  white: { r: 255, g: 245, b: 230 },
  gold: { r: 255, g: 180, b: 40 },
  yellow: { r: 255, g: 220, b: 40 },
  orange: { r: 255, g: 120, b: 20 },
  purple: { r: 160, g: 60, b: 220 },
  pink: { r: 255, g: 100, b: 160 },
  silver: { r: 200, g: 210, b: 220 },
  cyan: { r: 40, g: 220, b: 230 },
  warm: { r: 255, g: 180, b: 100 }
};

export const COLOR_WORD = {
  /** Default flash length when the word has no duration. */
  defaultHold: 0.4,
  maxHold: 1.2,
  minHold: 0.12,
  brightness: 100,
  /** Cap how many colour-word hits we turn into cues in one generation. */
  maxHits: 400
} as const;

export interface ColorWordHit {
  t: number;
  d: number;
  word: string;
  color: RGB;
}

export interface ColorWordReport {
  hits: number;
  wordsMatched: string[];
  lightIds: string[];
  cues: number;
}

export interface ColorWordResult {
  effects: Effect[];
  report: ColorWordReport;
}

const round3 = (value: number): number => Math.round(value * 1000) / 1000;

const normalizeToken = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[^a-z]/g, '');

/** Strip punctuation and match against COLOR_WORD_MAP. */
export function matchColorWords(words: LyricWord[]): ColorWordHit[] {
  const hits: ColorWordHit[] = [];
  for (const word of words) {
    const key = normalizeToken(word.w);
    const color = COLOR_WORD_MAP[key];
    if (!color) continue;
    const rawD = typeof word.d === 'number' && word.d > 0 ? word.d : COLOR_WORD.defaultHold;
    const d = Math.min(COLOR_WORD.maxHold, Math.max(COLOR_WORD.minHold, rawD));
    hits.push({ t: word.t, d: round3(d), word: key, color });
    if (hits.length >= COLOR_WORD.maxHits) break;
  }
  return hits;
}

const isColorCapableLocal = (light: Light): boolean => {
  if (getTransportType(light) !== 'local_lan') return false;
  if (light.type === LightType.GeenioSocket) return false;
  if (light.type === LightType.GoveeStripWhite) return false;
  return true;
};

/**
 * Add colour-word flashes on local-LAN RGB lights. Does not trim base cues (words are sparse accents).
 */
export function applyColorWordCues(
  base: Effect[],
  input: {
    words: LyricWord[];
    lights: Light[];
    newId: () => string;
    songDuration?: number;
  }
): ColorWordResult {
  const hits = matchColorWords(input.words);
  const lights = input.lights.filter(isColorCapableLocal);
  if (hits.length === 0 || lights.length === 0) {
    return {
      effects: base,
      report: { hits: hits.length, wordsMatched: [], lightIds: lights.map(l => l.id), cues: 0 }
    };
  }

  const limit =
    typeof input.songDuration === 'number' && input.songDuration > 0 ? input.songDuration : Number.POSITIVE_INFINITY;
  const added: Effect[] = [];
  const matched = new Set<string>();

  for (const hit of hits) {
    if (hit.t >= limit) continue;
    matched.add(hit.word);
    const end = Math.min(round3(hit.t + hit.d), limit);
    if (end <= hit.t + 0.05) continue;
    for (const light of lights) {
      added.push({
        id: input.newId(),
        lightId: light.id,
        startTime: hit.t,
        endTime: end,
        type: EffectType.Color,
        parameters: {
          color: { ...hit.color },
          brightness: COLOR_WORD.brightness,
          colorWord: true
        }
      });
    }
  }

  return {
    effects: [...base, ...added],
    report: {
      hits: hits.length,
      wordsMatched: [...matched].sort(),
      lightIds: lights.map(l => l.id),
      cues: added.length
    }
  };
}
