/**
 * Read-only client for the playlist player's public now-playing endpoints.
 * Dev: goes through the Vite `/player-api` proxy (GET only). Built app: set VITE_PLAYER_URL
 * (the player must then allow this origin via CORS); without it, now-playing is simply hidden.
 */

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

const apiBase = (): string | null => {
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

class NowPlayingService {
  private durations = new Map<string, number>();
  private mappingsLoaded = false;

  isAvailable(): boolean {
    return apiBase() !== null;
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
    const base = apiBase();
    if (!base) throw new Error('Now playing is not configured');

    const state = await getJson<PlayerState>(`${base}/nowplaying/state`);
    let duration = typeof state.duration === 'number' && state.duration > 0 ? state.duration : 0;
    if (!duration && state.payload) {
      await this.loadDurations(base);
      duration = this.durations.get(state.payload) ?? 0;
    }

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
  }
}

export const nowPlayingService = new NowPlayingService();

export const formatClock = (seconds: number): string => {
  const total = Math.max(0, Math.floor(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
};
