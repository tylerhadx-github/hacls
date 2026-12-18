/**
 * Same-origin client for the HACLS integration's authenticated views (`custom_components/hacls/http.py`).
 *
 * The Designer is a static SPA inside an HA iframe panel. HA's REST API does not treat a normal
 * browser login cookie as API auth — it expects `Authorization: Bearer <access_token>`. The main HA
 * UI already keeps that token in `localStorage.hassTokens` on this origin; we read it here so session
 * calls work over LAN and over a public hostname (DDNS / tunnel), without a pasted long-lived token.
 *
 * Session mode is compiled in only for the HACLS build (`HACLS_BUILD=1`); other builds keep the
 * pasted-token path. Never fall back to a hard-coded address or embed a long-lived token in the build.
 */
import axios from 'axios';
import type { AudioAnalysisResult } from '../types/models';

const BASE: string = typeof __HA_SESSION_BASE__ === 'string' ? __HA_SESSION_BASE__ : '';

export const SESSION_MODE: boolean = typeof __HA_SESSION_MODE__ === 'boolean' && __HA_SESSION_MODE__;
export const sessionBase = (): string => BASE;

type HaTokenCache = { tokens?: { access_token?: string } | null };

declare global {
  interface Window {
    __tokenCache?: HaTokenCache;
  }
}

const tokenFromAuthData = (data: unknown): string | null => {
  if (!data || typeof data !== 'object') return null;
  const token = (data as { access_token?: unknown }).access_token;
  return typeof token === 'string' && token ? token : null;
};

/**
 * Access token from the logged-in Home Assistant UI (same origin).
 * Prefer the parent frame's in-memory cache (always fresh), then localStorage,
 * then the `<home-assistant>` element's auth — iframe panels do not get `hass` injected.
 */
const readHaAccessToken = (): string | null => {
  try {
    const fromParentCache = tokenFromAuthData(window.parent?.__tokenCache?.tokens);
    if (fromParentCache) return fromParentCache;
  } catch {
    // Parent unreachable (should not happen for same-origin panel iframe).
  }

  try {
    const raw = localStorage.getItem('hassTokens');
    if (raw) {
      const fromStorage = tokenFromAuthData(JSON.parse(raw));
      if (fromStorage) return fromStorage;
    }
  } catch {
    // Private mode / quota / corrupt JSON.
  }

  try {
    const el = window.parent?.document?.querySelector('home-assistant') as
      | { hass?: { auth?: { data?: unknown; accessToken?: unknown } } }
      | null;
    const auth = el?.hass?.auth;
    const fromHass =
      tokenFromAuthData(auth?.data) ||
      (typeof auth?.accessToken === 'string' && auth.accessToken ? auth.accessToken : null);
    if (fromHass) return fromHass;
  } catch {
    // Ignore.
  }

  return null;
};

/**
 * A light or switch, as returned by `/api/hacls/entities`. Only public data: entity id, display name,
 * whether it is a light or a switch, the effect names it supports, and its live state (for the kiosk
 * and Live preview poller: state, brightness, and optional RGB).
 */
export interface SessionEntity {
  entity_id: string;
  name: string;
  type: string;
  effects: string[];
  state: string;
  brightness: number | null;
  /** Live RGB when the entity reports one; null for switches and on/off-only lights. */
  rgb_color: [number, number, number] | null;
  last_changed: string;
}

const api = axios.create({ baseURL: BASE, withCredentials: true });

export const fetchAssistantStatus = async (entityId: string, signal: AbortSignal): Promise<unknown> =>
  (await api.get('/hacls/ai/status', { params: { entityId }, signal, timeout: 65000 })).data;
export const postAssistantSuggestion = async (body: unknown, signal: AbortSignal): Promise<unknown> =>
  (await api.post('/hacls/ai/suggest', body, { signal, timeout: 65000 })).data;

api.interceptors.request.use((config) => {
  const token = readHaAccessToken();
  if (token) {
    config.headers = config.headers ?? {};
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

const isUsableBody = (value: unknown): boolean =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const toStringArray = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

const toNullableNumber = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

const toRgbColor = (value: unknown): [number, number, number] | null => {
  if (!Array.isArray(value) || value.length < 3) return null;
  const r = value[0];
  const g = value[1];
  const b = value[2];
  if (typeof r !== 'number' || typeof g !== 'number' || typeof b !== 'number') return null;
  if (![r, g, b].every((n) => Number.isFinite(n))) return null;
  return [r, g, b];
};

export const fetchSessionEntities = async (): Promise<SessionEntity[]> => {
  if (!SESSION_MODE || BASE === '') throw new Error('HACLS session mode is not available in this build.');
  const { data } = await api.get('/hacls/entities');
  if (!Array.isArray(data)) throw new Error('HACLS returned an unexpected entity list.');
  const out: SessionEntity[] = [];
  for (const item of data) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    if (typeof row.entity_id !== 'string') continue;
    out.push({
      entity_id: row.entity_id,
      name: typeof row.name === 'string' && row.name ? row.name : row.entity_id,
      type: typeof row.type === 'string' ? row.type : 'light',
      effects: toStringArray(row.effects),
      state: typeof row.state === 'string' ? row.state : 'unknown',
      brightness: toNullableNumber(row.brightness),
      rgb_color: toRgbColor(row.rgb_color),
      last_changed: typeof row.last_changed === 'string' ? row.last_changed : '',
    });
  }
  return out;
};

/** A script, as returned by `/api/hacls/scripts` (read-only, same shape the REST path produces). */
export interface SessionScript {
  entity_id: string;
  state: string;
  attributes: {
    alias?: string;
    friendly_name?: string;
    last_triggered?: string;
    mode?: string;
  };
}

const toOptionalString = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined;

export const fetchSessionScripts = async (): Promise<SessionScript[]> => {
  if (!SESSION_MODE || BASE === '') throw new Error('HACLS session mode is not available in this build.');
  const { data } = await api.get('/hacls/scripts');
  if (!Array.isArray(data)) throw new Error('HACLS returned an unexpected script list.');
  const out: SessionScript[] = [];
  for (const item of data) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    if (typeof row.entity_id !== 'string') continue;
    const attrs = (item && typeof item === 'object' ? (row.attributes as Record<string, unknown>) : {}) ?? {};
    out.push({
      entity_id: row.entity_id,
      state: typeof row.state === 'string' ? row.state : 'off',
      attributes: {
        alias: toOptionalString(attrs.alias),
        friendly_name: toOptionalString(attrs.friendly_name),
        last_triggered: toOptionalString(attrs.last_triggered),
        mode: toOptionalString(attrs.mode),
      },
    });
  }
  return out;
};

/** One script's stored config (`alias`, `sequence`, `mode`), read from scripts.yaml inside HA. */
export const fetchSessionScriptConfig = async (
  objectId: string
): Promise<{ alias?: string; sequence: unknown[]; mode?: string }> => {
  if (!SESSION_MODE || BASE === '') throw new Error('HACLS session mode is not available in this build.');
  const { data } = await api.get(`/hacls/scripts/${encodeURIComponent(objectId)}`);
  if (!isUsableBody(data)) throw new Error('HACLS returned an unexpected script config.');
  const row = data as Record<string, unknown>;
  return {
    alias: toOptionalString(row.alias),
    sequence: Array.isArray(row.sequence) ? row.sequence : [],
    mode: toOptionalString(row.mode),
  };
};

export const fetchSessionHealth = async (): Promise<void> => {
  if (!SESSION_MODE || BASE === '') throw new Error('HACLS session mode is not available in this build.');
  const { data } = await api.get('/hacls/health');
  if (!isUsableBody(data) || (data as Record<string, unknown>).ok !== true) {
    throw new Error('HACLS did not report healthy.');
  }
};

export const fetchSessionConfig = async (): Promise<Record<string, unknown>> => {
  if (!SESSION_MODE || BASE === '') throw new Error('HACLS session mode is not available in this build.');
  const { data } = await api.get('/hacls/config');
  if (!isUsableBody(data)) throw new Error('HACLS returned unexpected configuration.');
  return data as Record<string, unknown>;
};

/** Docker-compatible now-playing payload from `GET /api/hacls/nowplaying`. */
export interface SessionNowPlaying {
  payload?: string | null;
  songFilename?: string | null;
  songTitle?: string;
  isPlaying?: boolean;
  currentPosition?: number;
  duration?: number;
  lastUpdate?: string;
  startTime?: string;
  serverTimeUtc?: string;
  effectiveStartTimeUtc?: string;
  lightStartupOffsetSeconds?: number;
}

export const fetchSessionNowPlaying = async (): Promise<SessionNowPlaying> => {
  if (!SESSION_MODE || BASE === '') throw new Error('HACLS session mode is not available in this build.');
  const { data } = await api.get('/hacls/nowplaying');
  if (!isUsableBody(data)) throw new Error('HACLS returned unexpected now-playing state.');
  return data as SessionNowPlaying;
};

/**
 * Analyze a song via the integration (`POST /api/hacls/analyze`). Same camelCase
 * `AudioAnalysisResult` shape the .NET analyzer returns. Requires session credentials.
 */
export const analyzeSessionAudio = async (file: File): Promise<AudioAnalysisResult> => {
  if (!SESSION_MODE || BASE === '') throw new Error('HACLS session mode is not available in this build.');
  const formData = new FormData();
  formData.append('file', file);
  try {
    const { data } = await api.post('/hacls/analyze', formData, {
      // Let the browser set multipart boundary; long songs + FFT can take a while on a Pi-class host.
      timeout: 300_000,
    });
    if (!isUsableBody(data)) throw new Error('HACLS returned unexpected analysis data.');
    return data as AudioAnalysisResult;
  } catch (err: unknown) {
    if (axios.isAxiosError(err)) {
      const body = err.response?.data;
      let text = err.message;
      if (typeof body === 'string' && body.trim()) {
        text = body.trim();
      } else if (body && typeof body === 'object' && typeof (body as { message?: unknown }).message === 'string') {
        text = (body as { message: string }).message;
      }
      throw new Error(text || 'Song analysis failed.');
    }
    throw err;
  }
};

/** True when the integration returned HTTP 404 (endpoint not merged yet). */
export const isSessionNotFound = (err: unknown): boolean =>
  axios.isAxiosError(err) && err.response?.status === 404;

const axiosMessage = (err: unknown, fallback: string): string => {
  if (!axios.isAxiosError(err)) return fallback;
  const body = err.response?.data;
  if (typeof body === 'string' && body.trim()) return body.trim();
  if (body && typeof body === 'object' && typeof (body as { message?: unknown }).message === 'string') {
    return (body as { message: string }).message;
  }
  return err.message || fallback;
};

// ---------------------------------------------------------------------------
// Config (GET/PUT /api/hacls/config)
// ---------------------------------------------------------------------------

export type AudioServingMode = 'off' | 'lan_only' | 'public_ok';

export interface SessionHaclsConfig {
  version?: number;
  setupComplete?: boolean;
  housePackId?: string;
  audioServing?: AudioServingMode;
  showWindow?: {
    start?: { mode?: string; offsetMinutes?: number; time?: string };
    end?: string;
    guardLeadMinutes?: number;
  };
  timeZone?: string;
  gapSeconds?: number;
  lightStartupOffsetSeconds?: number;
  scriptPrefix?: string;
  playlistLoopAlias?: string;
  /** Entry options mirrored into the merged config. */
  mqtt_play_topic?: string;
  access_mode?: string;
  domain?: string;
  player_url?: string;
  [key: string]: unknown;
}

export const putSessionConfig = async (body: Record<string, unknown>): Promise<SessionHaclsConfig> => {
  if (!SESSION_MODE || BASE === '') throw new Error('HACLS session mode is not available in this build.');
  try {
    const { data } = await api.put('/hacls/config', body);
    if (!isUsableBody(data)) throw new Error('HACLS returned unexpected configuration.');
    return data as SessionHaclsConfig;
  } catch (err: unknown) {
    if (isSessionNotFound(err)) throw new Error('Settings API is not available yet (404).');
    throw new Error(axiosMessage(err, 'Could not save settings.'));
  }
};

// ---------------------------------------------------------------------------
// Library (list / show CRUD / audio)
// ---------------------------------------------------------------------------

export interface SessionLibraryShowSummary {
  id: string;
  name: string;
  updatedAt: string;
  audioFileName?: string;
  duration?: number;
  payload?: string;
  /** Present when index/API exposes stub kind (e.g. `legacy_stub`). */
  kind?: string;
}

export interface SessionLibraryIndex {
  version: number;
  shows: SessionLibraryShowSummary[];
}

export const fetchSessionLibrary = async (): Promise<SessionLibraryIndex> => {
  if (!SESSION_MODE || BASE === '') throw new Error('HACLS session mode is not available in this build.');
  try {
    const { data } = await api.get('/hacls/library');
    if (!isUsableBody(data)) throw new Error('HACLS returned an unexpected library index.');
    const row = data as Record<string, unknown>;
    const showsRaw = Array.isArray(row.shows) ? row.shows : [];
    const shows: SessionLibraryShowSummary[] = [];
    for (const item of showsRaw) {
      if (!item || typeof item !== 'object') continue;
      const s = item as Record<string, unknown>;
      if (typeof s.id !== 'string') continue;
      shows.push({
        id: s.id,
        name: typeof s.name === 'string' && s.name ? s.name : s.id,
        updatedAt: typeof s.updatedAt === 'string' ? s.updatedAt : '',
        audioFileName: toOptionalString(s.audioFileName),
        duration: typeof s.duration === 'number' ? s.duration : undefined,
        payload: toOptionalString(s.payload),
        kind: toOptionalString(s.kind),
      });
    }
    return { version: typeof row.version === 'number' ? row.version : 1, shows };
  } catch (err: unknown) {
    if (isSessionNotFound(err)) return { version: 1, shows: [] };
    throw new Error(axiosMessage(err, 'Could not load the HA library.'));
  }
};

export const fetchSessionLibraryShow = async (id: string): Promise<Record<string, unknown>> => {
  if (!SESSION_MODE || BASE === '') throw new Error('HACLS session mode is not available in this build.');
  try {
    const { data } = await api.get(`/hacls/library/shows/${encodeURIComponent(id)}`);
    if (!isUsableBody(data)) throw new Error('HACLS returned an unexpected show.');
    return data as Record<string, unknown>;
  } catch (err: unknown) {
    if (isSessionNotFound(err)) throw new Error('Show not found in the HA library (404).');
    throw new Error(axiosMessage(err, 'Could not open the show.'));
  }
};

export const putSessionLibraryShow = async (
  id: string,
  show: Record<string, unknown>
): Promise<Record<string, unknown>> => {
  if (!SESSION_MODE || BASE === '') throw new Error('HACLS session mode is not available in this build.');
  try {
    const { data } = await api.put(`/hacls/library/shows/${encodeURIComponent(id)}`, show);
    if (!isUsableBody(data)) return show;
    return data as Record<string, unknown>;
  } catch (err: unknown) {
    if (isSessionNotFound(err)) throw new Error('HA library API is not available yet (404).');
    throw new Error(axiosMessage(err, 'Could not save the show to the HA library.'));
  }
};

export const deleteSessionLibraryShow = async (id: string, deleteAudio = false): Promise<void> => {
  if (!SESSION_MODE || BASE === '') throw new Error('HACLS session mode is not available in this build.');
  try {
    await api.delete(`/hacls/library/shows/${encodeURIComponent(id)}`, {
      params: deleteAudio ? { deleteAudio: 1 } : undefined,
    });
  } catch (err: unknown) {
    if (isSessionNotFound(err)) throw new Error('HA library API is not available yet (404).');
    throw new Error(axiosMessage(err, 'Could not delete the show.'));
  }
};

export const putSessionLibraryAudio = async (filename: string, file: Blob): Promise<void> => {
  if (!SESSION_MODE || BASE === '') throw new Error('HACLS session mode is not available in this build.');
  const bare = filename.replace(/^.*[/\\]/, '');
  try {
    await api.put(`/hacls/library/audio/${encodeURIComponent(bare)}`, file, {
      headers: { 'Content-Type': file.type || 'application/octet-stream' },
      timeout: 120_000,
    });
  } catch (err: unknown) {
    if (isSessionNotFound(err)) throw new Error('HA library audio API is not available yet (404).');
    throw new Error(axiosMessage(err, 'Could not upload audio to the HA library.'));
  }
};

// ---------------------------------------------------------------------------
// Mappings (GET/PUT /api/hacls/mappings)
// ---------------------------------------------------------------------------

export const fetchSessionMappings = async (): Promise<unknown[]> => {
  if (!SESSION_MODE || BASE === '') throw new Error('HACLS session mode is not available in this build.');
  try {
    const { data } = await api.get('/hacls/mappings');
    return Array.isArray(data) ? data : [];
  } catch (err: unknown) {
    if (isSessionNotFound(err)) return [];
    throw new Error(axiosMessage(err, 'Could not load song mappings.'));
  }
};

export const putSessionMappings = async (mappings: unknown[]): Promise<unknown[]> => {
  if (!SESSION_MODE || BASE === '') throw new Error('HACLS session mode is not available in this build.');
  try {
    const { data } = await api.put('/hacls/mappings', mappings);
    return Array.isArray(data) ? data : mappings;
  } catch (err: unknown) {
    if (isSessionNotFound(err)) throw new Error('Mappings API is not available yet (404).');
    throw new Error(axiosMessage(err, 'Could not save song mappings.'));
  }
};

// ---------------------------------------------------------------------------
// Schedule (GET/PUT + start/stop + HA-owned playlist loop)
// Frozen HTTP: docs/delivery/hacls-ha-owned-playlist-loop.md §6
// ---------------------------------------------------------------------------

/** Who owns the nightly playlist loop (`schedule.json` / GET schedule). */
export type ScheduleLoopMode = 'mqtt_publisher' | 'ha_automation';

/**
 * Managed / adopted HA playlist-loop automation summary on GET `/api/hacls/schedule`.
 * `drift` is true when live SHA ≠ lastWrittenSha256 (hand-edit detected).
 */
export interface SessionHaLoopInfo {
  configId?: string | null;
  entityId?: string | null;
  alias?: string | null;
  enabled?: boolean;
  lastWrittenSha256?: string | null;
  drift?: boolean;
  writable?: boolean;
}

export interface SessionSchedule {
  version: number;
  enabled: boolean;
  playlist: string[];
  forceOutsideWindow: boolean;
  /** Default `mqtt_publisher` until the operator opts into HA automation ownership. */
  loopMode: ScheduleLoopMode;
  /** Present when the backend exposes HA loop state (0.6.5+). */
  haLoop?: SessionHaLoopInfo | null;
  /** Live engine state string (`idle` | `waiting` | `playing` | `stopped`). */
  status?: string;
  window_active?: boolean;
  current_show_id?: string | null;
  next_show_id?: string | null;
  playlist_index?: number;
  ends_at?: string | null;
}

export type HaLoopPreviewAction = 'adopt' | 'create' | 'blocked';

/** Response from `GET /api/hacls/schedule/ha-loop/preview` (no writes). */
export interface SessionHaLoopPreview {
  action: HaLoopPreviewAction;
  configId?: string | null;
  entityId?: string | null;
  alias?: string | null;
  /** Live pre-image SHA, or `"absent"` when creating. */
  expectSha256: string;
  drift: boolean;
  backupNeeded: boolean;
  writable: boolean;
  generatedConfig?: Record<string, unknown> | null;
  generatedYaml?: string;
  vocabularyNotes: string[];
  durationsUsed: Array<{ showId: string; durationSeconds: number; source?: string }>;
  warnings: string[];
  /** Optional free-form message when action is blocked. */
  message?: string;
}

export interface SessionHaLoopApplyRequest {
  confirm: true;
  expectSha256: string;
  forceHandEditOverwrite?: boolean;
  /** Opt into `ha_automation` after a successful write (BE does not auto-switch). */
  setLoopMode?: true | ScheduleLoopMode;
  /** Same meaning as schedule.forceOutsideWindow when applying inside the show window. */
  forceOutsideWindow?: boolean;
  windowAck?: boolean;
}

export interface SessionHaLoopApplyResponse {
  ok: boolean;
  configId?: string | null;
  entityId?: string | null;
  alias?: string | null;
  lastWrittenSha256?: string | null;
  loopMode?: ScheduleLoopMode;
  schedule?: SessionSchedule;
  warnings: string[];
  message?: string;
}

export interface SessionHaLoopBackupMeta {
  backupId: string;
  configId?: string | null;
  alias?: string | null;
  sha256?: string | null;
  savedAt?: string | null;
}

export interface SessionHaLoopRestoreRequest {
  backupId: string;
  expectSha256: string;
  confirm: true;
}

export interface SessionHaLoopRestoreResponse {
  ok: boolean;
  configId?: string | null;
  lastWrittenSha256?: string | null;
  schedule?: SessionSchedule;
  warnings: string[];
  message?: string;
}

const parseLoopMode = (value: unknown, fallback: ScheduleLoopMode = 'mqtt_publisher'): ScheduleLoopMode =>
  value === 'ha_automation' || value === 'mqtt_publisher' ? value : fallback;

const parseHaLoopInfo = (value: unknown): SessionHaLoopInfo | null => {
  if (!isUsableBody(value)) return null;
  const row = value as Record<string, unknown>;
  return {
    configId: typeof row.configId === 'string' ? row.configId : row.configId === null ? null : undefined,
    entityId: typeof row.entityId === 'string' ? row.entityId : row.entityId === null ? null : undefined,
    alias: typeof row.alias === 'string' ? row.alias : row.alias === null ? null : undefined,
    enabled: typeof row.enabled === 'boolean' ? row.enabled : undefined,
    lastWrittenSha256:
      typeof row.lastWrittenSha256 === 'string'
        ? row.lastWrittenSha256
        : row.lastWrittenSha256 === null
          ? null
          : undefined,
    drift: typeof row.drift === 'boolean' ? row.drift : undefined,
    writable: typeof row.writable === 'boolean' ? row.writable : undefined,
  };
};

const emptySchedule = (): SessionSchedule => ({
  version: 1,
  enabled: false,
  playlist: [],
  forceOutsideWindow: false,
  loopMode: 'mqtt_publisher',
});

const parseSchedulePayload = (data: unknown, fallback?: SessionSchedule): SessionSchedule => {
  const empty: SessionSchedule = fallback ?? emptySchedule();
  if (!isUsableBody(data)) return empty;
  const row = data as Record<string, unknown>;
  const statusObj =
    row.status && typeof row.status === 'object' && !Array.isArray(row.status)
      ? (row.status as Record<string, unknown>)
      : null;
  const statusString =
    typeof row.status === 'string'
      ? row.status
      : statusObj && typeof statusObj.state === 'string'
        ? statusObj.state
        : undefined;
  const haLoop = parseHaLoopInfo(row.haLoop);
  return {
    version: typeof row.version === 'number' ? row.version : empty.version,
    enabled: row.enabled === true,
    playlist: Array.isArray(row.playlist)
      ? row.playlist.filter((id): id is string => typeof id === 'string')
      : empty.playlist,
    forceOutsideWindow: row.forceOutsideWindow === true,
    loopMode: parseLoopMode(row.loopMode, empty.loopMode),
    haLoop: haLoop ?? empty.haLoop ?? null,
    status: statusString,
    window_active:
      typeof row.window_active === 'boolean'
        ? row.window_active
        : typeof statusObj?.window_active === 'boolean'
          ? statusObj.window_active
          : undefined,
    current_show_id:
      typeof row.current_show_id === 'string'
        ? row.current_show_id
        : typeof statusObj?.current_show_id === 'string'
          ? statusObj.current_show_id
          : null,
    next_show_id:
      typeof row.next_show_id === 'string'
        ? row.next_show_id
        : typeof statusObj?.next_show_id === 'string'
          ? statusObj.next_show_id
          : null,
    playlist_index:
      typeof row.playlist_index === 'number'
        ? row.playlist_index
        : typeof statusObj?.playlist_index === 'number'
          ? statusObj.playlist_index
          : undefined,
    ends_at:
      typeof row.ends_at === 'string'
        ? row.ends_at
        : typeof statusObj?.ends_at === 'string'
          ? statusObj.ends_at
          : null,
  };
};

const parseHaLoopPreview = (data: unknown): SessionHaLoopPreview => {
  const empty: SessionHaLoopPreview = {
    action: 'blocked',
    expectSha256: 'absent',
    drift: false,
    backupNeeded: false,
    writable: false,
    vocabularyNotes: [],
    durationsUsed: [],
    warnings: [],
  };
  if (!isUsableBody(data)) return empty;
  const row = data as Record<string, unknown>;
  const actionRaw = typeof row.action === 'string' ? row.action : 'blocked';
  const action: HaLoopPreviewAction =
    actionRaw === 'adopt' || actionRaw === 'create' || actionRaw === 'blocked' ? actionRaw : 'blocked';
  const durationsRaw = Array.isArray(row.durationsUsed) ? row.durationsUsed : [];
  const durationsUsed: SessionHaLoopPreview['durationsUsed'] = [];
  for (const item of durationsRaw) {
    if (!item || typeof item !== 'object') continue;
    const d = item as Record<string, unknown>;
    if (typeof d.showId !== 'string' || typeof d.durationSeconds !== 'number') continue;
    durationsUsed.push({
      showId: d.showId,
      durationSeconds: d.durationSeconds,
      source: toOptionalString(d.source),
    });
  }
  return {
    action,
    configId: typeof row.configId === 'string' ? row.configId : row.configId === null ? null : undefined,
    entityId: typeof row.entityId === 'string' ? row.entityId : row.entityId === null ? null : undefined,
    alias: typeof row.alias === 'string' ? row.alias : row.alias === null ? null : undefined,
    expectSha256: typeof row.expectSha256 === 'string' && row.expectSha256 ? row.expectSha256 : 'absent',
    drift: row.drift === true,
    backupNeeded: row.backupNeeded === true,
    writable: row.writable === true,
    generatedConfig: isUsableBody(row.generatedConfig)
      ? (row.generatedConfig as Record<string, unknown>)
      : row.generatedConfig === null
        ? null
        : undefined,
    generatedYaml: typeof row.generatedYaml === 'string' ? row.generatedYaml : undefined,
    vocabularyNotes: toStringArray(row.vocabularyNotes),
    durationsUsed,
    warnings: toStringArray(row.warnings),
    message: toOptionalString(row.message),
  };
};

const parseHaLoopApplyResponse = (data: unknown): SessionHaLoopApplyResponse => {
  if (!isUsableBody(data)) {
    return { ok: false, warnings: [], message: 'Unexpected apply response.' };
  }
  const row = data as Record<string, unknown>;
  return {
    ok: row.ok === true,
    configId: typeof row.configId === 'string' ? row.configId : row.configId === null ? null : undefined,
    entityId: typeof row.entityId === 'string' ? row.entityId : row.entityId === null ? null : undefined,
    alias: typeof row.alias === 'string' ? row.alias : row.alias === null ? null : undefined,
    lastWrittenSha256:
      typeof row.lastWrittenSha256 === 'string'
        ? row.lastWrittenSha256
        : row.lastWrittenSha256 === null
          ? null
          : undefined,
    loopMode: row.loopMode === 'ha_automation' || row.loopMode === 'mqtt_publisher' ? row.loopMode : undefined,
    schedule: isUsableBody(row.schedule) ? parseSchedulePayload(row.schedule) : undefined,
    warnings: toStringArray(row.warnings),
    message: toOptionalString(row.message),
  };
};

const parseHaLoopBackupMeta = (item: unknown): SessionHaLoopBackupMeta | null => {
  if (!item || typeof item !== 'object') return null;
  const row = item as Record<string, unknown>;
  // Prefer frozen `backupId`; accept `id` if a backend stub uses that key.
  const backupId =
    typeof row.backupId === 'string' && row.backupId
      ? row.backupId
      : typeof row.id === 'string' && row.id
        ? row.id
        : null;
  if (!backupId) return null;
  return {
    backupId,
    configId: typeof row.configId === 'string' ? row.configId : row.configId === null ? null : undefined,
    alias: typeof row.alias === 'string' ? row.alias : row.alias === null ? null : undefined,
    sha256: typeof row.sha256 === 'string' ? row.sha256 : row.sha256 === null ? null : undefined,
    savedAt: typeof row.savedAt === 'string' ? row.savedAt : row.savedAt === null ? null : undefined,
  };
};

const parseHaLoopRestoreResponse = (data: unknown): SessionHaLoopRestoreResponse => {
  if (!isUsableBody(data)) {
    return { ok: false, warnings: [], message: 'Unexpected restore response.' };
  }
  const row = data as Record<string, unknown>;
  return {
    ok: row.ok === true,
    configId: typeof row.configId === 'string' ? row.configId : row.configId === null ? null : undefined,
    lastWrittenSha256:
      typeof row.lastWrittenSha256 === 'string'
        ? row.lastWrittenSha256
        : row.lastWrittenSha256 === null
          ? null
          : undefined,
    schedule: isUsableBody(row.schedule) ? parseSchedulePayload(row.schedule) : undefined,
    warnings: toStringArray(row.warnings),
    message: toOptionalString(row.message),
  };
};

export const fetchSessionSchedule = async (): Promise<SessionSchedule> => {
  if (!SESSION_MODE || BASE === '') throw new Error('HACLS session mode is not available in this build.');
  const empty = emptySchedule();
  try {
    const { data } = await api.get('/hacls/schedule');
    return parseSchedulePayload(data, empty);
  } catch (err: unknown) {
    if (isSessionNotFound(err)) return empty;
    throw new Error(axiosMessage(err, 'Could not load the schedule.'));
  }
};

export interface PutSessionScheduleOptions {
  /** Required by BE when `loopMode` actually changes (409 without it). */
  confirmLoopMode?: boolean;
}

export const putSessionSchedule = async (
  schedule: SessionSchedule,
  options?: PutSessionScheduleOptions
): Promise<SessionSchedule> => {
  if (!SESSION_MODE || BASE === '') throw new Error('HACLS session mode is not available in this build.');
  try {
    const body: Record<string, unknown> = {
      version: schedule.version,
      enabled: schedule.enabled,
      playlist: schedule.playlist,
      forceOutsideWindow: schedule.forceOutsideWindow,
      loopMode: schedule.loopMode,
      ...(options?.confirmLoopMode ? { confirmLoopMode: true } : {}),
    };
    const { data } = await api.put('/hacls/schedule', body);
    return isUsableBody(data) ? parseSchedulePayload(data, schedule) : schedule;
  } catch (err: unknown) {
    if (isSessionNotFound(err)) throw new Error('Schedule API is not available yet (404).');
    throw new Error(axiosMessage(err, 'Could not save the schedule.'));
  }
};

export const postSessionScheduleStart = async (force = false): Promise<void> => {
  if (!SESSION_MODE || BASE === '') throw new Error('HACLS session mode is not available in this build.');
  try {
    await api.post('/hacls/schedule/start', force ? { force: true } : {});
  } catch (err: unknown) {
    if (isSessionNotFound(err)) throw new Error('Schedule start API is not available yet (404).');
    throw new Error(axiosMessage(err, 'Could not start the schedule.'));
  }
};

export const postSessionScheduleStop = async (): Promise<void> => {
  if (!SESSION_MODE || BASE === '') throw new Error('HACLS session mode is not available in this build.');
  try {
    await api.post('/hacls/schedule/stop');
  } catch (err: unknown) {
    if (isSessionNotFound(err)) throw new Error('Schedule stop API is not available yet (404).');
    throw new Error(axiosMessage(err, 'Could not stop the schedule.'));
  }
};

/** Play one library show via MQTT without enabling the nightly schedule loop. */
export const postSessionSchedulePlay = async (showId: string, force = false): Promise<void> => {
  if (!SESSION_MODE || BASE === '') throw new Error('HACLS session mode is not available in this build.');
  try {
    const { data } = await api.post('/hacls/schedule/play', { showId, force });
    if (!isUsableBody(data) || (data as { ok?: unknown }).ok !== true) {
      throw new Error('Home Assistant did not confirm playback.');
    }
  } catch (err: unknown) {
    if (isSessionNotFound(err)) throw new Error('Schedule play API is not available yet (404).');
    throw new Error(axiosMessage(err, 'Could not play that show.'));
  }
};

/** `GET /api/hacls/schedule/ha-loop/preview` — resolve adopt/create; no writes. */
export const fetchSessionHaLoopPreview = async (): Promise<SessionHaLoopPreview> => {
  if (!SESSION_MODE || BASE === '') throw new Error('HACLS session mode is not available in this build.');
  try {
    const { data } = await api.get('/hacls/schedule/ha-loop/preview');
    return parseHaLoopPreview(data);
  } catch (err: unknown) {
    if (isSessionNotFound(err)) {
      throw new Error('HA loop preview API is not available yet (404).');
    }
    throw new Error(axiosMessage(err, 'Could not preview the HA playlist loop.'));
  }
};

/** `POST /api/hacls/schedule/ha-loop/apply` — backup → write → set loopMode / fingerprint. */
export const postSessionVisitorToken = async (): Promise<Record<string, unknown>> => {
  if (!SESSION_MODE || BASE === '') throw new Error('HACLS session mode is not available in this build.');
  try {
    const { data } = await api.post('/hacls/visitor/token');
    if (!isUsableBody(data)) throw new Error('HACLS returned unexpected visitor token data.');
    return data as Record<string, unknown>;
  } catch (err: unknown) {
    if (isSessionNotFound(err)) throw new Error('Visitor token API is not available yet (404).');
    throw new Error(axiosMessage(err, 'Could not regenerate the visitor token.'));
  }
};

export const postSessionHaLoopApply = async (
  body: SessionHaLoopApplyRequest
): Promise<SessionHaLoopApplyResponse> => {
  if (!SESSION_MODE || BASE === '') throw new Error('HACLS session mode is not available in this build.');
  try {
    const { data } = await api.post('/hacls/schedule/ha-loop/apply', body);
    return parseHaLoopApplyResponse(data);
  } catch (err: unknown) {
    if (isSessionNotFound(err)) throw new Error('HA loop apply API is not available yet (404).');
    throw new Error(axiosMessage(err, 'Could not apply the HA playlist loop.'));
  }
};

/** `GET /api/hacls/schedule/ha-loop/backups` — metadata list (no full dumps). */
export const fetchSessionHaLoopBackups = async (): Promise<SessionHaLoopBackupMeta[]> => {
  if (!SESSION_MODE || BASE === '') throw new Error('HACLS session mode is not available in this build.');
  try {
    const { data } = await api.get('/hacls/schedule/ha-loop/backups');
    const list = Array.isArray(data)
      ? data
      : isUsableBody(data) && Array.isArray((data as { backups?: unknown }).backups)
        ? ((data as { backups: unknown[] }).backups)
        : [];
    const out: SessionHaLoopBackupMeta[] = [];
    for (const item of list) {
      const meta = parseHaLoopBackupMeta(item);
      if (meta) out.push(meta);
    }
    return out;
  } catch (err: unknown) {
    if (isSessionNotFound(err)) return [];
    throw new Error(axiosMessage(err, 'Could not list HA loop backups.'));
  }
};

/** `POST /api/hacls/schedule/ha-loop/restore` — restore a listed backup with expectSha guards. */
export const postSessionHaLoopRestore = async (
  body: SessionHaLoopRestoreRequest
): Promise<SessionHaLoopRestoreResponse> => {
  if (!SESSION_MODE || BASE === '') throw new Error('HACLS session mode is not available in this build.');
  try {
    const { data } = await api.post('/hacls/schedule/ha-loop/restore', body);
    return parseHaLoopRestoreResponse(data);
  } catch (err: unknown) {
    if (isSessionNotFound(err)) throw new Error('HA loop restore API is not available yet (404).');
    throw new Error(axiosMessage(err, 'Could not restore the HA playlist loop backup.'));
  }
};

// ---------------------------------------------------------------------------
// Lyrics resolve (lookup / Whisper) — POST/GET /api/hacls/lyrics/*
// ---------------------------------------------------------------------------

export type LyricsFetchSource = 'lookup' | 'auto';

export interface SessionLyricWord {
  t: number;
  d?: number;
  w: string;
}

export interface SessionLyricsFetchResult {
  version: number;
  words: SessionLyricWord[];
  source: string;
  warnings: string[];
  wordCount: number;
  message?: string;
  needsWhisper?: boolean;
  whisperAvailable?: boolean;
  whisperHint?: string;
  meta?: Record<string, unknown>;
}

export interface SessionLyricsWhisperStart {
  jobId: string;
  status: string;
  source: string;
}

export interface SessionLyricsJob {
  jobId: string;
  status: 'queued' | 'running' | 'done' | 'error' | string;
  source: string;
  message?: string;
  words?: SessionLyricWord[];
  version?: number;
  warnings?: string[];
  wordCount?: number;
}

const assertSessionMode = (): void => {
  if (!SESSION_MODE || BASE === '') {
    throw new Error('HACLS session mode is not available in this build.');
  }
};

const parseLyricWords = (value: unknown): SessionLyricWord[] => {
  if (!Array.isArray(value)) return [];
  const out: SessionLyricWord[] = [];
  for (const row of value) {
    if (!row || typeof row !== 'object') continue;
    const rec = row as Record<string, unknown>;
    if (typeof rec.t !== 'number' || typeof rec.w !== 'string') continue;
    const item: SessionLyricWord = { t: rec.t, w: rec.w };
    if (typeof rec.d === 'number' && rec.d > 0) item.d = rec.d;
    out.push(item);
  }
  return out;
};

const parseLyricsFetchResult = (
  row: Record<string, unknown>,
  fallbackSource: string,
): SessionLyricsFetchResult => {
  const words = parseLyricWords(row.words);
  return {
    version: typeof row.version === 'number' ? row.version : 1,
    words,
    source: typeof row.source === 'string' ? row.source : fallbackSource,
    warnings: toStringArray(row.warnings),
    wordCount: typeof row.wordCount === 'number' ? row.wordCount : words.length,
    message: toOptionalString(row.message),
    needsWhisper: row.needsWhisper === true,
    whisperAvailable: row.whisperAvailable === true,
    whisperHint: toOptionalString(row.whisperHint),
    meta: isUsableBody(row.meta) ? (row.meta as Record<string, unknown>) : undefined,
  };
};

const parseLyricsJob = (row: Record<string, unknown>, fallbackJobId: string): SessionLyricsJob => ({
  jobId: typeof row.jobId === 'string' ? row.jobId : fallbackJobId,
  status: typeof row.status === 'string' ? row.status : 'error',
  source: typeof row.source === 'string' ? row.source : 'whisper',
  message: toOptionalString(row.message),
  words: parseLyricWords(row.words),
  version: typeof row.version === 'number' ? row.version : undefined,
  warnings: toStringArray(row.warnings),
  wordCount: typeof row.wordCount === 'number' ? row.wordCount : undefined,
});

/** `POST /api/hacls/lyrics/fetch` — LRCLIB lookup or auto (miss → needsWhisper). */
export const postSessionLyricsFetch = async (body: {
  source: LyricsFetchSource;
  title: string;
  artist?: string;
  durationSeconds?: number;
}): Promise<SessionLyricsFetchResult> => {
  assertSessionMode();
  try {
    const { data } = await api.post('/hacls/lyrics/fetch', body, { timeout: 60_000 });
    if (!isUsableBody(data)) throw new Error('Unexpected lyrics fetch response.');
    return parseLyricsFetchResult(data as Record<string, unknown>, body.source);
  } catch (err: unknown) {
    if (isSessionNotFound(err)) throw new Error('Lyrics fetch API is not available yet (404).');
    throw new Error(axiosMessage(err, 'Could not fetch lyrics.'));
  }
};

/** `POST /api/hacls/lyrics/whisper` — start optional faster-whisper job (multipart file). */
export const postSessionLyricsWhisper = async (file: File): Promise<SessionLyricsWhisperStart> => {
  assertSessionMode();
  const formData = new FormData();
  formData.append('file', file);
  try {
    const { data } = await api.post('/hacls/lyrics/whisper', formData, { timeout: 60_000 });
    if (!isUsableBody(data) || typeof (data as { jobId?: unknown }).jobId !== 'string') {
      throw new Error('Unexpected Whisper start response.');
    }
    const row = data as Record<string, unknown>;
    return {
      jobId: row.jobId as string,
      status: typeof row.status === 'string' ? row.status : 'queued',
      source: typeof row.source === 'string' ? row.source : 'whisper',
    };
  } catch (err: unknown) {
    if (isSessionNotFound(err)) throw new Error('Whisper lyrics API is not available yet (404).');
    throw new Error(axiosMessage(err, 'Could not start Whisper transcription.'));
  }
};

/** `GET /api/hacls/lyrics/jobs/{jobId}` — poll Whisper job. */
export const fetchSessionLyricsJob = async (jobId: string): Promise<SessionLyricsJob> => {
  assertSessionMode();
  try {
    const { data } = await api.get(`/hacls/lyrics/jobs/${encodeURIComponent(jobId)}`);
    if (!isUsableBody(data)) throw new Error('Unexpected lyrics job response.');
    return parseLyricsJob(data as Record<string, unknown>, jobId);
  } catch (err: unknown) {
    if (isSessionNotFound(err)) throw new Error('Lyrics job API is not available yet (404).');
    throw new Error(axiosMessage(err, 'Could not load lyrics job.'));
  }
};

// ---------------------------------------------------------------------------
// Legacy setup detect / import (GET/POST /api/hacls/legacy/*)
// ---------------------------------------------------------------------------

export type LegacyDetectConfidence = 'none' | 'low' | 'medium' | 'high';

export interface LegacyDetectPlaylistLoop {
  found: boolean;
  entityId?: string;
  alias?: string;
  enabled?: boolean;
}

export interface LegacyDetectPlaylistIndex {
  found: boolean;
  entityId?: string;
  friendlyName?: string;
  value?: number;
  min?: number;
  max?: number;
  step?: number;
}

export interface LegacyDetectShowWindowSide {
  found: boolean;
  entityId?: string;
  alias?: string;
  inferred?: { mode?: string; offsetMinutes?: number; end?: string };
}

export interface LegacyDetectProposedShowWindow {
  start?: { mode?: string; offsetMinutes?: number; time?: string };
  end?: string;
  guardLeadMinutes?: number;
}

export interface LegacyDetectShowWindow {
  startAutomation?: LegacyDetectShowWindowSide;
  endAutomation?: LegacyDetectShowWindowSide;
  proposedShowWindow?: LegacyDetectProposedShowWindow | null;
  parseNotes?: string[];
}

export interface LegacyDetectSong {
  proposedShowId: string;
  name: string;
  payload?: string;
  durationSeconds?: number;
  automationEntityId?: string | null;
  scriptEntityId?: string | null;
  alreadyInLibrary?: boolean;
  notes?: string[];
}

export interface LegacyDetectHaclsState {
  libraryShowCount: number;
  schedulePlaylistCount: number;
  scheduleEnabled?: boolean;
  playlistLoopAlias?: string;
  scriptPrefix?: string;
}

/** Response from `GET /api/hacls/legacy/detect` (frozen contract §1). */
export interface LegacyDetectResponse {
  version: number;
  detected: boolean;
  confidence: LegacyDetectConfidence;
  playlistLoop?: LegacyDetectPlaylistLoop;
  playlistIndex?: LegacyDetectPlaylistIndex;
  showWindow?: LegacyDetectShowWindow;
  songs: LegacyDetectSong[];
  proposedPlaylist: string[];
  dualFireRisk: boolean;
  warnings: string[];
  hacls: LegacyDetectHaclsState;
}

export interface LegacyImportRequest {
  version?: number;
  syncShowWindow?: boolean;
  songIds?: string[] | null;
  replacePlaylist?: boolean;
}

/** Response from `POST /api/hacls/legacy/import` (frozen contract §1). */
export interface LegacyImportResponse {
  version: number;
  ok: boolean;
  importedShowIds: string[];
  updatedMappings: number;
  schedule: {
    enabled: boolean;
    playlist: string[];
    forceOutsideWindow: boolean;
  };
  settingsSynced?: {
    showWindow?: boolean;
    playlistIndexEntity?: boolean;
  };
  dualFireRisk: boolean;
  warnings: string[];
  skipped: unknown[];
}

const emptyLegacyDetect = (): LegacyDetectResponse => ({
  version: 1,
  detected: false,
  confidence: 'none',
  songs: [],
  proposedPlaylist: [],
  dualFireRisk: false,
  warnings: [],
  hacls: { libraryShowCount: 0, schedulePlaylistCount: 0 },
});

const parseLegacyDetectSong = (item: unknown): LegacyDetectSong | null => {
  if (!item || typeof item !== 'object') return null;
  const row = item as Record<string, unknown>;
  if (typeof row.proposedShowId !== 'string' || !row.proposedShowId) return null;
  return {
    proposedShowId: row.proposedShowId,
    name: typeof row.name === 'string' && row.name ? row.name : row.proposedShowId,
    payload: toOptionalString(row.payload),
    durationSeconds: typeof row.durationSeconds === 'number' ? row.durationSeconds : undefined,
    automationEntityId: typeof row.automationEntityId === 'string' ? row.automationEntityId : null,
    scriptEntityId: typeof row.scriptEntityId === 'string' ? row.scriptEntityId : null,
    alreadyInLibrary: row.alreadyInLibrary === true,
    notes: toStringArray(row.notes),
  };
};

const parseLegacyDetect = (data: unknown): LegacyDetectResponse => {
  const empty = emptyLegacyDetect();
  if (!isUsableBody(data)) return empty;
  const row = data as Record<string, unknown>;
  const songsRaw = Array.isArray(row.songs) ? row.songs : [];
  const songs: LegacyDetectSong[] = [];
  for (const item of songsRaw) {
    const song = parseLegacyDetectSong(item);
    if (song) songs.push(song);
  }
  const loop =
    row.playlistLoop && typeof row.playlistLoop === 'object' && !Array.isArray(row.playlistLoop)
      ? (row.playlistLoop as Record<string, unknown>)
      : null;
  const index =
    row.playlistIndex && typeof row.playlistIndex === 'object' && !Array.isArray(row.playlistIndex)
      ? (row.playlistIndex as Record<string, unknown>)
      : null;
  const window =
    row.showWindow && typeof row.showWindow === 'object' && !Array.isArray(row.showWindow)
      ? (row.showWindow as Record<string, unknown>)
      : null;
  const proposed =
    window?.proposedShowWindow &&
    typeof window.proposedShowWindow === 'object' &&
    !Array.isArray(window.proposedShowWindow)
      ? (window.proposedShowWindow as Record<string, unknown>)
      : null;
  const startSide =
    window?.startAutomation && typeof window.startAutomation === 'object'
      ? (window.startAutomation as Record<string, unknown>)
      : null;
  const endSide =
    window?.endAutomation && typeof window.endAutomation === 'object'
      ? (window.endAutomation as Record<string, unknown>)
      : null;
  const haclsRow =
    row.hacls && typeof row.hacls === 'object' && !Array.isArray(row.hacls)
      ? (row.hacls as Record<string, unknown>)
      : null;
  const confidenceRaw = typeof row.confidence === 'string' ? row.confidence : 'none';
  const confidence: LegacyDetectConfidence =
    confidenceRaw === 'high' || confidenceRaw === 'medium' || confidenceRaw === 'low' || confidenceRaw === 'none'
      ? confidenceRaw
      : 'none';

  return {
    version: typeof row.version === 'number' ? row.version : 1,
    detected: row.detected === true,
    confidence,
    playlistLoop: loop
      ? {
          found: loop.found === true,
          entityId: toOptionalString(loop.entityId),
          alias: toOptionalString(loop.alias),
          enabled: typeof loop.enabled === 'boolean' ? loop.enabled : undefined,
        }
      : undefined,
    playlistIndex: index
      ? {
          found: index.found === true,
          entityId: toOptionalString(index.entityId),
          friendlyName: toOptionalString(index.friendlyName),
          value: typeof index.value === 'number' ? index.value : undefined,
          min: typeof index.min === 'number' ? index.min : undefined,
          max: typeof index.max === 'number' ? index.max : undefined,
          step: typeof index.step === 'number' ? index.step : undefined,
        }
      : undefined,
    showWindow: window
      ? {
          startAutomation: startSide
            ? {
                found: startSide.found === true,
                entityId: toOptionalString(startSide.entityId),
                alias: toOptionalString(startSide.alias),
                inferred:
                  startSide.inferred && typeof startSide.inferred === 'object'
                    ? (startSide.inferred as LegacyDetectShowWindowSide['inferred'])
                    : undefined,
              }
            : undefined,
          endAutomation: endSide
            ? {
                found: endSide.found === true,
                entityId: toOptionalString(endSide.entityId),
                alias: toOptionalString(endSide.alias),
                inferred:
                  endSide.inferred && typeof endSide.inferred === 'object'
                    ? (endSide.inferred as LegacyDetectShowWindowSide['inferred'])
                    : undefined,
              }
            : undefined,
          proposedShowWindow: proposed
            ? {
                start:
                  proposed.start && typeof proposed.start === 'object'
                    ? (proposed.start as LegacyDetectProposedShowWindow['start'])
                    : undefined,
                end: toOptionalString(proposed.end),
                guardLeadMinutes:
                  typeof proposed.guardLeadMinutes === 'number' ? proposed.guardLeadMinutes : undefined,
              }
            : null,
          parseNotes: toStringArray(window.parseNotes),
        }
      : undefined,
    songs,
    proposedPlaylist: Array.isArray(row.proposedPlaylist)
      ? row.proposedPlaylist.filter((id): id is string => typeof id === 'string')
      : [],
    dualFireRisk: row.dualFireRisk === true,
    warnings: toStringArray(row.warnings),
    hacls: {
      libraryShowCount:
        typeof haclsRow?.libraryShowCount === 'number' ? haclsRow.libraryShowCount : 0,
      schedulePlaylistCount:
        typeof haclsRow?.schedulePlaylistCount === 'number' ? haclsRow.schedulePlaylistCount : 0,
      scheduleEnabled:
        typeof haclsRow?.scheduleEnabled === 'boolean' ? haclsRow.scheduleEnabled : undefined,
      playlistLoopAlias: toOptionalString(haclsRow?.playlistLoopAlias),
      scriptPrefix: toOptionalString(haclsRow?.scriptPrefix),
    },
  };
};

export const fetchSessionLegacyDetect = async (): Promise<LegacyDetectResponse> => {
  if (!SESSION_MODE || BASE === '') throw new Error('HACLS session mode is not available in this build.');
  try {
    const { data } = await api.get('/hacls/legacy/detect');
    return parseLegacyDetect(data);
  } catch (err: unknown) {
    if (isSessionNotFound(err)) return emptyLegacyDetect();
    throw new Error(axiosMessage(err, 'Could not detect a legacy Home Assistant setup.'));
  }
};

export const postSessionLegacyImport = async (
  body?: LegacyImportRequest
): Promise<LegacyImportResponse> => {
  if (!SESSION_MODE || BASE === '') throw new Error('HACLS session mode is not available in this build.');
  const payload: LegacyImportRequest = {
    version: 1,
    syncShowWindow: true,
    songIds: null,
    replacePlaylist: true,
    ...body,
  };
  try {
    const { data } = await api.post('/hacls/legacy/import', payload);
    if (!isUsableBody(data)) throw new Error('HACLS returned an unexpected import response.');
    const row = data as Record<string, unknown>;
    const scheduleRow =
      row.schedule && typeof row.schedule === 'object' && !Array.isArray(row.schedule)
        ? (row.schedule as Record<string, unknown>)
        : null;
    const synced =
      row.settingsSynced && typeof row.settingsSynced === 'object' && !Array.isArray(row.settingsSynced)
        ? (row.settingsSynced as Record<string, unknown>)
        : null;
    return {
      version: typeof row.version === 'number' ? row.version : 1,
      ok: row.ok === true,
      importedShowIds: Array.isArray(row.importedShowIds)
        ? row.importedShowIds.filter((id): id is string => typeof id === 'string')
        : [],
      updatedMappings: typeof row.updatedMappings === 'number' ? row.updatedMappings : 0,
      schedule: {
        enabled: scheduleRow?.enabled === true,
        playlist: Array.isArray(scheduleRow?.playlist)
          ? scheduleRow.playlist.filter((id): id is string => typeof id === 'string')
          : [],
        forceOutsideWindow: scheduleRow?.forceOutsideWindow === true,
      },
      settingsSynced: synced
        ? {
            showWindow: synced.showWindow === true,
            playlistIndexEntity: synced.playlistIndexEntity === true,
          }
        : undefined,
      dualFireRisk: row.dualFireRisk === true,
      warnings: toStringArray(row.warnings),
      skipped: Array.isArray(row.skipped) ? row.skipped : [],
    };
  } catch (err: unknown) {
    if (isSessionNotFound(err)) throw new Error('Legacy import API is not available yet (404).');
    throw new Error(axiosMessage(err, 'Could not import the legacy setup.'));
  }
};

// ---------------------------------------------------------------------------
// House packs (GET /api/hacls/packs)
// ---------------------------------------------------------------------------

export interface SessionHousePack {
  id: string;
  name: string;
  meshProfile?: string;
  garageSideDefault?: string;
  version?: number;
}

export const fetchSessionPacks = async (): Promise<SessionHousePack[]> => {
  if (!SESSION_MODE || BASE === '') throw new Error('HACLS session mode is not available in this build.');
  try {
    const { data } = await api.get('/hacls/packs');
    const list = Array.isArray(data)
      ? data
      : isUsableBody(data) && Array.isArray((data as { packs?: unknown }).packs)
        ? ((data as { packs: unknown[] }).packs)
        : [];
    const out: SessionHousePack[] = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const row = item as Record<string, unknown>;
      if (typeof row.id !== 'string') continue;
      out.push({
        id: row.id,
        name: typeof row.name === 'string' && row.name ? row.name : row.id,
        meshProfile: toOptionalString(row.meshProfile),
        garageSideDefault: toOptionalString(row.garageSideDefault),
        version: typeof row.version === 'number' ? row.version : undefined,
      });
    }
    return out;
  } catch (err: unknown) {
    if (isSessionNotFound(err)) return [];
    throw new Error(axiosMessage(err, 'Could not load house packs.'));
  }
};
