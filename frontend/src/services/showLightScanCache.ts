/**
 * Browser cache of which lights the user's Home Assistant scripts use, so a slow scan is not repeated.
 * It holds only entity ids, counts and script ids; never a script config. Scoped scans are merged by script:
 * rescanning a script replaces its earlier entry, so counts never double up.
 */

export const SCAN_CACHE_KEY = 'audioanalyzer_show_light_scan_v1';
const CACHE_VERSION = 1;

export interface CachedScript {
  /** ms since epoch when this script was read */
  at: number;
  /** true when the script looked like a show (see the heuristic) and so counts toward usage */
  counted: boolean;
  /** light/switch entity ids it uses (only those that existed in Home Assistant when scanned) */
  entities: string[];
}

export interface CachedScope {
  label: string;
  at: number;
  scripts: number;
}

export interface ShowLightScanCache {
  version: typeof CACHE_VERSION;
  updatedAt: number;
  /** newest first, at most `MAX_SCOPES` */
  scopes: CachedScope[];
  /** script entity id -> what was read */
  scripts: Record<string, CachedScript>;
}

const MAX_SCOPES = 12;

const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string');

const isCachedScript = (value: unknown): value is CachedScript => {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return Number.isFinite(v.at) && typeof v.counted === 'boolean' && isStringArray(v.entities);
};

export const emptyCache = (): ShowLightScanCache => ({ version: CACHE_VERSION, updatedAt: 0, scopes: [], scripts: {} });

/** Reads and validates the cache; anything unexpected is treated as no cache. */
export const loadScanCache = (storage: Pick<Storage, 'getItem'> = localStorage): ShowLightScanCache | null => {
  try {
    const raw = storage.getItem(SCAN_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ShowLightScanCache>;
    if (parsed?.version !== CACHE_VERSION || typeof parsed.scripts !== 'object' || parsed.scripts === null || Array.isArray(parsed.scripts) || !Array.isArray(parsed.scopes)) return null;
    const scripts: Record<string, CachedScript> = {};
    for (const [id, entry] of Object.entries(parsed.scripts)) if (isCachedScript(entry)) scripts[id] = entry;
    const scopes = parsed.scopes.filter(
      (s): s is CachedScope => typeof s?.label === 'string' && Number.isFinite(s?.at) && Number.isFinite(s?.scripts)
    );
    if (Object.keys(scripts).length === 0) return null;
    return { version: CACHE_VERSION, updatedAt: Number.isFinite(parsed.updatedAt) ? (parsed.updatedAt as number) : 0, scopes: dedupeScopes(scopes), scripts };
  } catch {
    return null;
  }
};

export const saveScanCache = (cache: ShowLightScanCache, storage: Pick<Storage, 'setItem'> = localStorage): boolean => {
  try {
    storage.setItem(SCAN_CACHE_KEY, JSON.stringify(cache));
    return true;
  } catch {
    return false;
  }
};

const baseLabel = (label: string) => label.replace(/ \(partial\)$/, '');

/** Newest first, one entry per scope label (a partial scan and a full scan of the same show count once), capped. */
const dedupeScopes = (scopes: CachedScope[]): CachedScope[] => {
  const seen = new Set<string>();
  const result: CachedScope[] = [];
  for (const scope of [...scopes].sort((a, b) => b.at - a.at)) {
    const key = baseLabel(scope.label);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(scope);
  }
  return result.slice(0, MAX_SCOPES);
};

/** Union of the old cache and a finished (or stopped) scan; newer reads of the same script replace older ones. */
export const mergeScan = (
  previous: ShowLightScanCache | null,
  read: Record<string, { counted: boolean; entities: string[] }>,
  scopeLabel: string,
  now = Date.now()
): ShowLightScanCache => {
  const base = previous ?? emptyCache();
  const scripts = { ...base.scripts };
  for (const [id, entry] of Object.entries(read)) scripts[id] = { at: now, counted: entry.counted, entities: [...entry.entities].sort() };
  const scopes = dedupeScopes([{ label: scopeLabel, at: now, scripts: Object.keys(read).length }, ...base.scopes]);
  return { version: CACHE_VERSION, updatedAt: now, scopes, scripts };
};

/** entity id -> number of counted scripts using it; entities Home Assistant no longer lists are left out. */
export const usageFromCache = (cache: ShowLightScanCache, knownIds?: ReadonlySet<string>): Map<string, number> => {
  const usage = new Map<string, number>();
  for (const script of Object.values(cache.scripts)) {
    if (!script.counted) continue;
    for (const id of new Set(script.entities)) {
      if (knownIds && !knownIds.has(id)) continue;
      usage.set(id, (usage.get(id) ?? 0) + 1);
    }
  }
  return usage;
};

export const describeCache = (cache: ShowLightScanCache): { when: string; scope: string; scripts: number } => {
  const newest = cache.scopes[0];
  const scriptCount = Object.keys(cache.scripts).length;
  const at = new Date(newest?.at ?? cache.updatedAt);
  const when = Number.isNaN(at.getTime()) ? 'earlier' : at.toLocaleString();
  const scope = cache.scopes.length > 1
    ? `${newest?.label ?? 'scan'} (merged with ${cache.scopes.length - 1} earlier scan${cache.scopes.length === 2 ? '' : 's'})`
    : (newest?.label ?? 'scan');
  return { when, scope, scripts: scriptCount };
};

/**
 * Drops cached scripts that Home Assistant no longer lists. Returns null when nothing is left.
 * Call it only with a complete list of script entity ids.
 */
export const pruneCache = (cache: ShowLightScanCache, liveScriptIds: ReadonlySet<string>): ShowLightScanCache | null => {
  const scripts: Record<string, CachedScript> = {};
  for (const [id, entry] of Object.entries(cache.scripts)) if (liveScriptIds.has(id)) scripts[id] = entry;
  const kept = Object.keys(scripts).length;
  if (kept === 0) return null;
  if (kept === Object.keys(cache.scripts).length) return cache;
  return { ...cache, scripts };
};

export const clearScanCache = (storage: Pick<Storage, 'removeItem'> = localStorage): void => {
  try {
    storage.removeItem(SCAN_CACHE_KEY);
  } catch {
    /* storage blocked: nothing to clear */
  }
};