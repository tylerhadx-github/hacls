/**
 * The strip-scene allowlist per palette theme: which device scenes a palette-locked show may use on LED strips.
 * Saved in localStorage per theme name and validated on every read (it is browser data, not trusted). Pure and
 * Vue-free; the storage is passed in so the checks can run without a browser.
 */
import { cleanSceneNames } from './stripScenes';

export const SCENE_ALLOWLIST_KEY = 'audioanalyzer_scene_allowlist';

const MAX_THEMES = 40;
const MAX_THEME_NAME_LENGTH = 80;
const MAX_SCENES_PER_THEME = 100;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Theme name to allowed scene names. A theme with nothing checked has no entry. */
export type SceneAllowlists = Record<string, string[]>;

type ReadableStorage = Pick<Storage, 'getItem'>;
type WritableStorage = Pick<Storage, 'setItem'>;

/** Keep only well-formed entries: a plain theme name mapped to a short list of clean scene names. */
export function sanitizeSceneAllowlists(raw: unknown): SceneAllowlists {
  const out: SceneAllowlists = Object.create(null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  let themes = 0;
  for (const [theme, value] of Object.entries(raw as Record<string, unknown>)) {
    if (themes >= MAX_THEMES) break;
    if (!theme || theme.length > MAX_THEME_NAME_LENGTH || FORBIDDEN_KEYS.has(theme)) continue;
    const names = cleanSceneNames(value).slice(0, MAX_SCENES_PER_THEME);
    if (names.length === 0) continue;
    out[theme] = names;
    themes++;
  }
  return out;
}

/** A copy of the per-theme lists with one theme's list replaced (an empty list removes the entry). Nothing is saved. */
export function withThemeAllowlist(lists: SceneAllowlists, themeName: string, names: readonly string[]): SceneAllowlists {
  return sanitizeSceneAllowlists({ ...lists, [themeName]: [...names] });
}

export function loadSceneAllowlists(storage?: ReadableStorage): SceneAllowlists {
  try {
    const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined);
    const text = store?.getItem(SCENE_ALLOWLIST_KEY);
    return sanitizeSceneAllowlists(text ? JSON.parse(text) : undefined);
  } catch {
    return sanitizeSceneAllowlists(undefined);
  }
}

export function saveSceneAllowlists(lists: SceneAllowlists, storage?: WritableStorage): void {
  try {
    const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined);
    store?.setItem(SCENE_ALLOWLIST_KEY, JSON.stringify(sanitizeSceneAllowlists(lists)));
  } catch {
    // storage full or disabled: the allowlist then lasts for this session only
  }
}
