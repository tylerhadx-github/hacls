/**
 * Browser cache of the Home Assistant script configs that "Import from Home Assistant" reads, so a page refresh does not
 * redo the slow reads (about 9 s each, one at a time). It is a small IndexedDB database of its own, never the show
 * library's (`audioanalyzer_library`).
 *
 * - Key: the script entity id. Value: the config object as read, when it was read, and a content hash.
 * - It stores script configs only. No token, no URL, no headers: a row is built here from fixed fields.
 * - Everything read back from storage is untrusted: rows that are not plain, well-formed, JSON-shaped, hash-matching
 *   data are dropped (and deleted). Keys named `__proto__`, `constructor` or `prototype` are never accepted.
 * - Bounded: at most `MAX_SCRIPTS` scripts and `MAX_TOTAL_CHARS` of config JSON; the oldest reads go first.
 * - If IndexedDB is unavailable or full the cache still works for this page visit (in memory) and says so in `note`.
 * - Two tabs share the store by row, so writes never overwrite each other; `refresh()` re-reads the store (call it before
 *   relying on the cache in a tab that has been open for a while).
 *
 * This module must stay free of Vue so `yarn check:scriptcache` can run it under Node.
 */

export const SCRIPT_CACHE_DB_NAME = 'audioanalyzer_script_configs';
export const SCRIPT_CACHE_DB_VERSION = 1;
export const SCRIPT_CACHE_STORE = 'configs';

/** Most scripts kept. One show is about 11 scripts, so this is about 10 shows. */
export const MAX_SCRIPTS = 120;
/** One config bigger than this is used but not cached (the biggest one measured is 164 KB). */
export const MAX_ENTRY_CHARS = 1_000_000;
/** Total config JSON kept; 24 MB is far below browser quotas and about 150 of the biggest configs. */
export const MAX_TOTAL_CHARS = 24_000_000;

const MAX_DEPTH = 64;
const MAX_NODES = 400_000;
const MAX_FUTURE_MS = 24 * 3600 * 1000;
const ENTITY_ID = /^script\.[A-Za-z0-9][A-Za-z0-9_]{0,127}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** A script config as Home Assistant returns it: a JSON object with a `sequence` array. */
export type ScriptConfig = Record<string, unknown> & { sequence: unknown[] };

/** What is written to storage. Built by `buildRow` only; nothing else is ever stored. */
export interface StoredRow {
  id: string;
  config: ScriptConfig;
  fetchedAt: number;
  hash: string;
}

export interface ScriptConfigEntry {
  id: string;
  /** a fresh copy: callers may change it */
  config: ScriptConfig;
  /** ms since epoch when Home Assistant was read */
  fetchedAt: number;
  hash: string;
}

/** The storage the cache needs. IndexedDB implements it (`openIndexedDbStore`); the fixture check injects a stub. */
export interface ScriptConfigStore {
  getAll(): Promise<unknown[]>;
  put(row: StoredRow): Promise<void>;
  delete(ids: Array<string | number>): Promise<void>;
  clear(): Promise<void>;
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/** Canonical (key-sorted) JSON text of a JSON-shaped value, or null when it has anything else in it. */
const canonicalize = (value: unknown, depth: number, budget: { nodes: number }): string | null => {
  budget.nodes += 1;
  if (budget.nodes > MAX_NODES || depth > MAX_DEPTH) return null;
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return JSON.stringify(value);
    case 'number':
      return Number.isFinite(value) ? JSON.stringify(value) : null;
    case 'object':
      break;
    default:
      return null;
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (let i = 0; i < value.length; i++) {
      if (!(i in value)) return null;
      const part = canonicalize(value[i], depth + 1, budget);
      if (part === null) return null;
      parts.push(part);
    }
    return `[${parts.join(',')}]`;
  }
  if (!isPlainRecord(value)) return null;
  const parts: string[] = [];
  for (const key of Object.keys(value).sort()) {
    if (FORBIDDEN_KEYS.has(key)) return null;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor)) return null;
    const part = canonicalize(descriptor.value, depth + 1, budget);
    if (part === null) return null;
    parts.push(`${JSON.stringify(key)}:${part}`);
  }
  return `{${parts.join(',')}}`;
};

/** cyrb53: a fast 53-bit string hash. It detects a damaged or changed row; it is not a security measure. */
const hashText = (text: string): string => {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0');
};

export interface CheckedConfig {
  /** the config as read (key order kept), for storing and handing back */
  json: string;
  hash: string;
}

/**
 * A config is cacheable when it is a plain JSON object whose `sequence` is a non-empty array. Anything else (empty
 * sequence, functions, symbols, non-finite numbers, prototype keys, odd objects, absurd depth) is refused.
 */
export const checkConfig = (value: unknown): CheckedConfig | null => {
  if (!isPlainRecord(value) || !Array.isArray(value.sequence) || value.sequence.length === 0) return null;
  const canonical = canonicalize(value, 0, { nodes: 0 });
  if (canonical === null) return null;
  const json = JSON.stringify(value);
  if (json.length > MAX_ENTRY_CHARS) return null;
  return { json, hash: hashText(canonical) };
};

interface Held {
  id: string;
  json: string;
  fetchedAt: number;
  hash: string;
  /** not in storage (storage failed): kept for this page visit only */
  unsaved: boolean;
}

/** Validates one row read from storage. Anything unexpected returns null. */
const readRow = (raw: unknown, now: number): Held | null => {
  if (!isPlainRecord(raw)) return null;
  const { id, config, fetchedAt, hash } = raw;
  if (typeof id !== 'string' || !ENTITY_ID.test(id)) return null;
  if (typeof fetchedAt !== 'number' || !Number.isFinite(fetchedAt) || fetchedAt <= 0 || fetchedAt > now + MAX_FUTURE_MS) return null;
  if (typeof hash !== 'string') return null;
  const checked = checkConfig(config);
  if (!checked || checked.hash !== hash) return null;
  return { id, json: checked.json, fetchedAt, hash, unsaved: false };
};

export interface PutResult {
  stored: boolean;
  /** why nothing was cached */
  reason?: 'invalid-id' | 'invalid-config';
  /** the config differs from the cached copy that was replaced (false for a first read) */
  changed?: boolean;
  /** true when it is only in memory because storage failed */
  memoryOnly?: boolean;
}

export interface CacheStatus {
  total: number;
  cached: number;
  /** the oldest read among the cached ones, ms since epoch */
  oldestAt?: number;
  newestAt?: number;
}

export interface PutOptions {
  /** ids that must not be evicted to make room (the scripts of the show being loaded) */
  keep?: ReadonlySet<string>;
  now?: number;
}

export interface ScriptConfigCache {
  /** Loads from storage the first time; later calls return at once. Never rejects. */
  ready(): Promise<void>;
  /** Re-reads storage (another tab may have written or cleared it). Never rejects. */
  refresh(): Promise<void>;
  has(id: string): boolean;
  get(id: string): ScriptConfigEntry | undefined;
  /** Read time and hash without copying the config. */
  peek(id: string): { fetchedAt: number; hash: string } | undefined;
  statusFor(ids: readonly string[]): CacheStatus;
  /** Save a config that was just read. Invalid configs are refused. Never rejects. */
  put(id: string, config: unknown, options?: PutOptions): Promise<PutResult>;
  /** Forget one script (call after the designer writes it to Home Assistant). */
  invalidate(id: string): Promise<void>;
  clear(): Promise<void>;
  readonly size: number;
  /** false when storage is unavailable or failing; the cache then lasts only until the page is closed */
  readonly persistent: boolean;
  /** one short line for the UI, empty when everything is fine */
  readonly note: string;
  /** Bumped on every change, for views. */
  readonly revision: number;
  subscribe(listener: () => void): () => void;
}

const NOTE_UNAVAILABLE = 'Cached scripts cannot be saved in this browser (private mode?), so they only last until you refresh the page.';
const NOTE_FAILED = 'Could not save cached scripts to browser storage (it may be full), so some only last until you refresh the page.';

/** The cache logic over any store. `openStore` is called once (and again by `refresh` while storage is down). */
export const createScriptConfigCache = (openStore: () => Promise<ScriptConfigStore>): ScriptConfigCache => {
  const held = new Map<string, Held>();
  const listeners = new Set<() => void>();
  let store: ScriptConfigStore | null = null;
  let opened: Promise<void> | null = null;
  let loaded = false;
  let storageFailed = false;
  let revision = 0;

  const changed = () => {
    revision += 1;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        /* a broken view must not break the cache */
      }
    }
  };

  const openOnce = (): Promise<void> => {
    opened ??= Promise.resolve().then(openStore).then(
      opened_ => {
        store = opened_;
      },
      () => {
        store = null;
      }
    );
    return opened;
  };

  const totalChars = () => {
    let sum = 0;
    for (const entry of held.values()) sum += entry.json.length;
    return sum;
  };

  const dropFromStore = async (ids: string[]) => {
    if (!store || ids.length === 0) return;
    try {
      await store.delete(ids);
    } catch {
      /* the rows are dropped from memory; a later load drops them again if they survive */
    }
  };

  /** Evicts the oldest reads until both bounds hold. Rows in `keep` are never evicted. */
  const enforceBounds = async (keep?: ReadonlySet<string>): Promise<string[]> => {
    const evicted: string[] = [];
    let chars = totalChars();
    const oldestFirst = [...held.values()].sort((a, b) => a.fetchedAt - b.fetchedAt);
    for (const entry of oldestFirst) {
      if (held.size <= MAX_SCRIPTS && chars <= MAX_TOTAL_CHARS) break;
      if (keep?.has(entry.id)) continue;
      held.delete(entry.id);
      chars -= entry.json.length;
      evicted.push(entry.id);
    }
    await dropFromStore(evicted);
    return evicted;
  };

  const loadFromStore = async (): Promise<void> => {
    await openOnce();
    if (!store) {
      loaded = true;
      return;
    }
    let rawRows: unknown[];
    try {
      rawRows = await store.getAll();
      storageFailed = false;
    } catch {
      loaded = true;
      storageFailed = true;
      return;
    }
    const now = Date.now();
    const fromStore = new Map<string, Held>();
    const bad: Array<string | number> = [];
    for (const raw of Array.isArray(rawRows) ? rawRows : []) {
      const row = readRow(raw, now);
      if (row) {
        const existing = fromStore.get(row.id);
        if (!existing || existing.fetchedAt < row.fetchedAt) fromStore.set(row.id, row);
      } else if (isPlainRecord(raw) && (typeof raw.id === 'string' || typeof raw.id === 'number')) {
        bad.push(raw.id);
      }
    }
    // Rows that only live in memory (storage failed when they were saved) survive a refresh.
    for (const entry of held.values()) if (entry.unsaved && !fromStore.has(entry.id)) fromStore.set(entry.id, entry);
    held.clear();
    for (const [id, entry] of fromStore) held.set(id, entry);
    loaded = true;
    if (bad.length > 0) {
      try {
        await store.delete(bad);
      } catch {
        /* dropped from memory anyway */
      }
    }
    await enforceBounds();
    changed();
  };

  let loading: Promise<void> | null = null;
  const load = (): Promise<void> => {
    loading ??= loadFromStore().finally(() => {
      loading = null;
    });
    return loading;
  };

  const ready = async (): Promise<void> => {
    if (!loaded) await load();
  };

  const toEntry = (entry: Held): ScriptConfigEntry => ({
    id: entry.id,
    config: JSON.parse(entry.json) as ScriptConfig,
    fetchedAt: entry.fetchedAt,
    hash: entry.hash
  });

  /** Writes one row; when storage refuses it (quota), drops the oldest quarter and tries once more. */
  const persist = async (entry: Held, keep?: ReadonlySet<string>): Promise<boolean> => {
    if (!store) return false;
    const row: StoredRow = { id: entry.id, config: JSON.parse(entry.json) as ScriptConfig, fetchedAt: entry.fetchedAt, hash: entry.hash };
    try {
      await store.put(row);
      return true;
    } catch {
      const victims = [...held.values()]
        .filter(candidate => candidate.id !== entry.id && !keep?.has(candidate.id))
        .sort((a, b) => a.fetchedAt - b.fetchedAt)
        .slice(0, Math.max(1, Math.ceil(held.size / 4)));
      for (const victim of victims) held.delete(victim.id);
      await dropFromStore(victims.map(v => v.id));
      try {
        await store.put(row);
        return true;
      } catch {
        return false;
      }
    }
  };

  return {
    ready,
    async refresh() {
      // when storage was unavailable the first time, try to open it again in case the failure was passing
      if (loaded && !store) opened = null;
      await load();
    },
    has: id => held.has(id),
    get(id) {
      const entry = held.get(id);
      return entry ? toEntry(entry) : undefined;
    },
    peek(id) {
      const entry = held.get(id);
      return entry ? { fetchedAt: entry.fetchedAt, hash: entry.hash } : undefined;
    },
    statusFor(ids) {
      const unique = [...new Set(ids)];
      let cached = 0;
      let oldestAt: number | undefined;
      let newestAt: number | undefined;
      for (const id of unique) {
        const entry = held.get(id);
        if (!entry) continue;
        cached += 1;
        oldestAt = oldestAt === undefined ? entry.fetchedAt : Math.min(oldestAt, entry.fetchedAt);
        newestAt = newestAt === undefined ? entry.fetchedAt : Math.max(newestAt, entry.fetchedAt);
      }
      return { total: unique.length, cached, oldestAt, newestAt };
    },
    async put(id, config, options = {}) {
      if (typeof id !== 'string' || !ENTITY_ID.test(id)) return { stored: false, reason: 'invalid-id' };
      const checked = checkConfig(config);
      if (!checked) return { stored: false, reason: 'invalid-config' };
      await ready();
      const previous = held.get(id);
      const entry: Held = { id, json: checked.json, fetchedAt: options.now ?? Date.now(), hash: checked.hash, unsaved: true };
      held.set(id, entry);
      const saved = await persist(entry, options.keep);
      // `persist` may have evicted rows to make room, so re-check the bounds with this id protected
      const keep = new Set(options.keep ?? []);
      keep.add(id);
      await enforceBounds(keep);
      entry.unsaved = !saved;
      if (!saved && store) storageFailed = true;
      else if (saved) storageFailed = false;
      changed();
      return { stored: true, changed: previous ? previous.hash !== checked.hash : false, memoryOnly: !saved };
    },
    async invalidate(id) {
      await ready();
      const existed = held.delete(id);
      await dropFromStore([id]);
      if (existed) changed();
    },
    async clear() {
      await ready();
      held.clear();
      if (store) {
        try {
          await store.clear();
        } catch {
          storageFailed = true;
        }
      }
      changed();
    },
    get size() {
      return held.size;
    },
    get persistent() {
      return store !== null && !storageFailed && [...held.values()].every(entry => !entry.unsaved);
    },
    get note() {
      if (!loaded) return '';
      if (!store) return NOTE_UNAVAILABLE;
      return storageFailed || [...held.values()].some(entry => entry.unsaved) ? NOTE_FAILED : '';
    },
    get revision() {
      return revision;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }
  };
};

/**
 * Cache hit or read: returns the cached config unless `force`, otherwise runs `read` and saves the result as soon as it
 * succeeds (so a cancel, timeout or crash later keeps it). A rejected `read` is rethrown and nothing is cached.
 */
export const loadThroughCache = async (
  cache: ScriptConfigCache,
  id: string,
  read: () => Promise<unknown>,
  options: { force?: boolean; keep?: ReadonlySet<string> } = {}
): Promise<{ config: ScriptConfig; source: 'cache' | 'ha'; fetchedAt?: number }> => {
  if (!options.force) {
    const hit = cache.get(id);
    if (hit) return { config: hit.config, source: 'cache', fetchedAt: hit.fetchedAt };
  }
  const config = await read();
  await cache.put(id, config, { keep: options.keep });
  return { config: config as ScriptConfig, source: 'ha' };
};

/** "just now", "5 min ago", "2 h ago", "3 days ago". */
export const formatAge = (ms: number): string => {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} days ago`;
};

// ---------------------------------------------------------------------------
// IndexedDB
// ---------------------------------------------------------------------------

const requestToPromise = <T>(db: IDBDatabase, mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> =>
  new Promise((resolve, reject) => {
    let request: IDBRequest<T> | void;
    const tx = db.transaction(SCRIPT_CACHE_STORE, mode);
    try {
      request = action(tx.objectStore(SCRIPT_CACHE_STORE));
    } catch (error) {
      reject(error);
      return;
    }
    tx.oncomplete = () => resolve(request ? request.result : undefined);
    tx.onerror = () => reject(tx.error ?? new Error('Script cache request failed.'));
    tx.onabort = () => reject(tx.error ?? new Error('Script cache request was aborted (storage may be full).'));
  });

/** Opens (creating if needed) the cache's own database. Rejects when IndexedDB is missing or blocked. */
export const openIndexedDbStore = (factory: IDBFactory | undefined = typeof indexedDB === 'undefined' ? undefined : indexedDB): Promise<ScriptConfigStore> =>
  new Promise((resolve, reject) => {
    if (!factory) {
      reject(new Error('IndexedDB is not available.'));
      return;
    }
    let request: IDBOpenDBRequest;
    try {
      request = factory.open(SCRIPT_CACHE_DB_NAME, SCRIPT_CACHE_DB_VERSION);
    } catch (error) {
      reject(error);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(SCRIPT_CACHE_STORE)) db.createObjectStore(SCRIPT_CACHE_STORE, { keyPath: 'id' });
    };
    request.onerror = () => reject(request.error ?? new Error('Could not open the script cache.'));
    request.onblocked = () => reject(new Error('The script cache is blocked by another tab.'));
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve({
        getAll: async () => ((await requestToPromise<unknown[]>(db, 'readonly', store => store.getAll())) ?? []),
        put: async row => {
          await requestToPromise(db, 'readwrite', store => store.put(row));
        },
        delete: async ids => {
          await requestToPromise(db, 'readwrite', store => {
            for (const id of ids) store.delete(id);
          });
        },
        clear: async () => {
          await requestToPromise(db, 'readwrite', store => store.clear());
        }
      });
    };
  });

/** The cache the designer uses. */
export const scriptConfigCache: ScriptConfigCache = createScriptConfigCache(() => openIndexedDbStore());

/** For the code that writes a script from the designer: forget the cached copy after the write succeeds. */
export const invalidateCachedScript = (entityId: string): Promise<void> => scriptConfigCache.invalidate(entityId);

/** For the code that writes a script from the designer: cache the config that was written (refused if it is not cacheable). */
export const updateCachedScript = (entityId: string, config: unknown): Promise<PutResult> => scriptConfigCache.put(entityId, config);
