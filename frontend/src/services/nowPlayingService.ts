/**
 * Read-only now-playing client.
 *
 * - HACLS session build: same-origin `GET /api/hacls/nowplaying` (HA login, no Docker player).
 * - Dev / standalone: Vite `/player-api` or `VITE_PLAYER_URL` against the Docker playlist player.
 */

import { SESSION_MODE, fetchSessionNowPlaying } from './haSessionApi';

export interface NowPlaying {
  isPlaying: boolean;
  title: string;
  /** Seconds into the song. */
  position: number;
  /** Seconds, or 0 when unknown. */
  duration: number;
}

interface PlayerState {
  payload?: string | null;
  songTitle?: string;
  isPlaying?: boolean;
  currentPosition?: number;
  duration?: number;
}

interface PlayerMapping {
  payload: string;
  title?: string;
  duration?: number;
}

const REQUEST_TIMEOUT_MS = 4000;

const dockerApiBase = (): string | null => {
  if (import.meta.env.DEV) return '/player-api';
  const configured = (import.meta.env.VITE_PLAYER_URL as string | undefined)?.trim().replace(/\/+$/, '');
  return configured ? `${configured}/api` : null;
};

const getJson = async <T>(url: string): Promise<T> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal, headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error(`Player returned ${response.status}`);
    return (await response.json()) as T;
  } finally {
    clearTimeout(timer);
  }
};

const toNowPlaying = (state: PlayerState, durationFallback: number): NowPlaying => {
  let duration = typeof state.duration === 'number' && state.duration > 0 ? state.duration : 0;
  if (!duration) duration = durationFallback;
  const rawPosition = typeof state.currentPosition === 'number' && state.currentPosition > 0 ? state.currentPosition : 0;
  const position = duration > 0 ? Math.min(rawPosition, duration) : rawPosition;
  // A finished song must not look like it is still playing.
  const finished = duration > 0 && rawPosition >= duration + 2;
  return {
    isPlaying: !!state.isPlaying && !finished,
    title: state.songTitle?.trim() || state.payload || 'Unknown song',
    position,
    duration
  };
};

class NowPlayingService {
  private durations = new Map<string, number>();
  private mappingsLoaded = false;

  isAvailable(): boolean {
    return SESSION_MODE || dockerApiBase() !== null;
  }

  private async loadDurations(base: string): Promise<void> {
    if (this.mappingsLoaded) return;
    try {
      const mappings = await getJson<PlayerMapping[]>(`${base}/nowplaying/mappings`);
      for (const mapping of mappings) {
        if (mapping.payload && typeof mapping.duration === 'number' && mapping.duration > 0) {
          this.durations.set(mapping.payload, mapping.duration);
        }
      }
      this.mappingsLoaded = true;
    } catch {
      // Progress then shows elapsed time only; try again on the next poll.
    }
  }

  async getNowPlaying(): Promise<NowPlaying> {
    if (SESSION_MODE) {
      const state = await fetchSessionNowPlaying();
      return toNowPlaying(state, 0);
    }

    const base = dockerApiBase();
    if (!base) throw new Error('Now playing is not configured');

    const state = await getJson<PlayerState>(`${base}/nowplaying/state`);
    let durationFallback = 0;
    if (!(typeof state.duration === 'number' && state.duration > 0) && state.payload) {
      await this.loadDurations(base);
      durationFallback = this.durations.get(state.payload) ?? 0;
    }
    return toNowPlaying(state, durationFallback);
  }
}

export const nowPlayingService = new NowPlayingService();

export const formatClock = (seconds: number): string => {
  const total = Math.max(0, Math.floor(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
};
