/**
 * Import word-timed lyrics for color-word cues.
 *
 * Accepts:
 * - HACLS timing JSON `{ version, words: [{ t, d?, w }] }`
 * - Enhanced LRC with word tags `<mm:ss.xx>word`
 * - Plain LRC line tags `[mm:ss.xx]line` (one mark per line; words split evenly when possible)
 *
 * Pure: no DOM, no store. Results never throw — the UI shows `error` as-is.
 */

export interface LyricWord {
  /** Start seconds from song start. */
  t: number;
  /** Hold length in seconds (optional). */
  d?: number;
  /** Word text (as imported; matching is case-insensitive later). */
  w: string;
}

export interface LyricsImportSuccess {
  ok: true;
  format: 'json' | 'lrc';
  words: LyricWord[];
  warnings: string[];
  summary: string;
}

export interface LyricsImportFailure {
  ok: false;
  error: string;
}

export type LyricsImportResult = LyricsImportSuccess | LyricsImportFailure;

export const LYRICS_IMPORT_LIMITS = {
  maxBytes: 2 * 1024 * 1024,
  maxWords: 20000,
  maxSeconds: 6 * 3600,
  maxWordLength: 40,
  maxLines: 100000
} as const;

const fail = (error: string): LyricsImportFailure => ({ ok: false, error });
const round3 = (value: number): number => Math.round(value * 1000) / 1000;

const cleanWord = (value: string): string =>
  // eslint-disable-next-line no-control-regex
  value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, LYRICS_IMPORT_LIMITS.maxWordLength);

/** Validate / bound untrusted lyric words (saved shows, imports). */
export function sanitizeLyricWords(value: unknown, duration?: number): LyricWord[] {
  if (!Array.isArray(value)) return [];
  const limit = typeof duration === 'number' && Number.isFinite(duration) && duration > 0
    ? duration
    : LYRICS_IMPORT_LIMITS.maxSeconds;
  const out: LyricWord[] = [];
  for (const row of value) {
    if (!row || typeof row !== 'object') continue;
    const rec = row as Record<string, unknown>;
    const tRaw = rec.t ?? rec.time ?? rec.start;
    const wRaw = rec.w ?? rec.word ?? rec.text;
    if (typeof tRaw !== 'number' || !Number.isFinite(tRaw) || tRaw < 0 || tRaw > limit) continue;
    if (typeof wRaw !== 'string') continue;
    const w = cleanWord(wRaw);
    if (!w) continue;
    let d: number | undefined;
    const dRaw = rec.d ?? rec.duration;
    if (typeof dRaw === 'number' && Number.isFinite(dRaw) && dRaw > 0) {
      d = Math.min(round3(dRaw), LYRICS_IMPORT_LIMITS.maxSeconds);
    }
    out.push({ t: round3(tRaw), ...(d !== undefined ? { d } : {}), w });
    if (out.length >= LYRICS_IMPORT_LIMITS.maxWords) break;
  }
  return out.sort((a, b) => a.t - b.t || a.w.localeCompare(b.w));
}

const parseClock = (mm: string, ss: string): number | null => {
  const minutes = Number(mm);
  const seconds = Number(ss);
  if (!Number.isFinite(minutes) || !Number.isFinite(seconds)) return null;
  const total = minutes * 60 + seconds;
  if (total < 0 || total > LYRICS_IMPORT_LIMITS.maxSeconds) return null;
  return round3(total);
};

/** Enhanced LRC: `[mm:ss.xx]<mm:ss.xx>word <mm:ss.xx>word` or plain `[mm:ss.xx]line`. */
export function parseLrcText(text: string): LyricsImportResult {
  if (text.length > LYRICS_IMPORT_LIMITS.maxBytes) {
    return fail(`That lyrics file is too large (max ${LYRICS_IMPORT_LIMITS.maxBytes / 1024 / 1024} MB).`);
  }
  const lines = text.split(/\r?\n/).slice(0, LYRICS_IMPORT_LIMITS.maxLines);
  const words: LyricWord[] = [];
  const warnings: string[] = [];
  let enhancedHits = 0;

  const wordTag = /<(\d{1,3}):(\d{1,2}(?:\.\d{1,3})?)>([^<]*)/g;
  const lineTag = /^\[(\d{1,3}):(\d{1,2}(?:\.\d{1,3})?)\](.*)$/;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('[ti:') || trimmed.startsWith('[ar:') || trimmed.startsWith('[al:')) continue;

    const enhanced: LyricWord[] = [];
    let match: RegExpExecArray | null;
    wordTag.lastIndex = 0;
    while ((match = wordTag.exec(trimmed)) !== null) {
      const t = parseClock(match[1], match[2]);
      const w = cleanWord(match[3]);
      if (t === null || !w) continue;
      enhanced.push({ t, w });
    }
    if (enhanced.length > 0) {
      enhancedHits += enhanced.length;
      for (let i = 0; i < enhanced.length; i++) {
        const next = enhanced[i + 1];
        const d = next ? Math.max(0.05, round3(next.t - enhanced[i].t)) : 0.35;
        words.push({ ...enhanced[i], d });
      }
      continue;
    }

    const lineMatch = lineTag.exec(trimmed);
    if (!lineMatch) continue;
    const t = parseClock(lineMatch[1], lineMatch[2]);
    if (t === null) continue;
    const rest = cleanWord(lineMatch[3].replace(/^\s+/, ''));
    if (!rest) continue;
    const parts = rest.split(/\s+/).filter(Boolean);
    if (parts.length <= 1) {
      words.push({ t, d: 0.5, w: rest });
    } else {
      // Evenly space words across ~0.4s each as a coarse fallback when word tags are missing.
      const step = 0.35;
      parts.forEach((part, i) => {
        words.push({ t: round3(t + i * step), d: step, w: part });
      });
      warnings.push('Some lines had no word tags; words were spaced evenly from the line time.');
    }
  }

  const sanitized = sanitizeLyricWords(words);
  if (sanitized.length === 0) {
    return fail('No timed words were found. Use enhanced LRC (`<mm:ss.xx>word`) or HACLS timing JSON.');
  }
  const uniqueWarnings = [...new Set(warnings)];
  return {
    ok: true,
    format: 'lrc',
    words: sanitized,
    warnings: uniqueWarnings,
    summary: `${sanitized.length} word${sanitized.length === 1 ? '' : 's'}${enhancedHits > 0 ? ' (enhanced LRC)' : ' (line LRC)'}`
  };
}

/** HACLS timing JSON or a bare `{ words: [...] }` / `[...]` array. */
export function parseLyricsJson(text: string): LyricsImportResult {
  if (text.length > LYRICS_IMPORT_LIMITS.maxBytes) {
    return fail(`That lyrics file is too large (max ${LYRICS_IMPORT_LIMITS.maxBytes / 1024 / 1024} MB).`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail('That file is not valid JSON.');
  }
  let rows: unknown = parsed;
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const rec = parsed as Record<string, unknown>;
    rows = rec.words ?? rec.Words;
  }
  const words = sanitizeLyricWords(rows);
  if (words.length === 0) {
    return fail('JSON must include a words array like [{ "t": 12.3, "d": 0.4, "w": "red" }].');
  }
  return {
    ok: true,
    format: 'json',
    words,
    warnings: [],
    summary: `${words.length} word${words.length === 1 ? '' : 's'} from JSON`
  };
}

export async function parseLyricsFile(file: File): Promise<LyricsImportResult> {
  if (file.size > LYRICS_IMPORT_LIMITS.maxBytes) {
    return fail(`That file is too large (max ${LYRICS_IMPORT_LIMITS.maxBytes / 1024 / 1024} MB).`);
  }
  const name = file.name.toLowerCase();
  const text = await file.text();
  if (name.endsWith('.json')) return parseLyricsJson(text);
  if (name.endsWith('.lrc') || name.endsWith('.txt')) {
    const asJson = text.trim().startsWith('{') || text.trim().startsWith('[')
      ? parseLyricsJson(text)
      : null;
    if (asJson?.ok) return asJson;
    return parseLrcText(text);
  }
  // Unknown extension: try JSON then LRC.
  if (text.trim().startsWith('{') || text.trim().startsWith('[')) {
    const json = parseLyricsJson(text);
    if (json.ok) return json;
  }
  return parseLrcText(text);
}

export function parseLyricsText(text: string): LyricsImportResult {
  const trimmed = text.trim();
  if (!trimmed) return fail('Paste timing JSON or LRC lyrics first.');
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return parseLyricsJson(trimmed);
  return parseLrcText(trimmed);
}
