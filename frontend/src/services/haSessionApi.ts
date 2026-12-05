/**
 * Same-origin client for the HACLS integration's authenticated views (`custom_components/hacls/http.py`).
 *
 * The Designer is built HTML, so it never sees the login Home Assistant already has. The integration
 * exposes `HomeAssistantView`s that require an authenticated request, and the browser inside the
 * sidebar panel carries the user's own credentials. Calling them therefore needs no pasted token and
 * no URL.
 *
 * Session mode is compiled in only for the HACLS build (`HACLS_BUILD=1`); other builds keep the
 * pasted-token path. Never fall back to a hard-coded address or a stored token here.
 */
import axios from 'axios';
import type { AudioAnalysisResult } from '../types/models';

const BASE: string = typeof __HA_SESSION_BASE__ === 'string' ? __HA_SESSION_BASE__ : '';

export const SESSION_MODE: boolean = typeof __HA_SESSION_MODE__ === 'boolean' && __HA_SESSION_MODE__;
export const sessionBase = (): string => BASE;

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
