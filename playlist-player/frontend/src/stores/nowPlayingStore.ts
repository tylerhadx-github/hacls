import { defineStore } from 'pinia';
import { nowPlayingService, type TimedStateSample } from '../services/nowPlayingService';
import type { NowPlayingState, SongMapping } from '../types/models';

const POLL_INTERVAL_MS = 2000;
const SYNC_INTERVAL_MS = 250;
const CLOCK_REFRESH_MS = 60000;
const CLOCK_SAMPLE_COUNT = 3;
// A routine refresh only replaces the offset when its RTT is comparable, or the old offset is this old
const CLOCK_MAX_AGE_MS = 5 * 60000;
const CLOCK_RETRY_MS = 10000;
const HARD_SEEK_SEC = 0.35;
const NUDGE_SEC = 0.06;
const NUDGE_GAIN = 0.15;
const MIN_RATE = 0.97;
const MAX_RATE = 1.03;
const END_GUARD_SEC = 0.12;
const SYNCED_SEC = 0.15;
const MAX_SEEK_LEAD_SEC = 1.0;
// Pause events this soon after a programmatic pause or load are not user pauses
const PROGRAMMATIC_PAUSE_WINDOW_MS = 500;

export type PlaybackStatus = 'connecting' | 'waiting' | 'starting' | 'playing' | 'ended';

interface NowPlayingStoreState {
  state: NowPlayingState;
  mappings: SongMapping[];
  hasLoadedState: boolean;
  stateReceivedAtMs: number;
  error: string | null;
  networkError: boolean;
  userInteracted: boolean;
  userPaused: boolean;
  sseConnected: boolean;
  clockOffsetMs: number;
  clockRttMs: number | null;
  finishedPlayKey: string;
  startingSoonSec: number;
  driftMs: number | null;
}

// The media element and timers stay outside reactive state so Vue never proxies them
let audio: HTMLAudioElement | null = null;
let removeAudioListeners: (() => void) | null = null;
let loadedPlayKey = '';
let playPending = false;
let ignorePauseUntilMs = 0;
let seekStartedMs: number | null = null;
let seekLeadSec = 0;
let clockSampledAtMs = 0;
let clockAttemptedAtMs = 0;
let calibrating = false;
let started = false;
let syncTimer: number | null = null;
let preRollTimer: number | null = null;
let pollTimer: number | null = null;
let clockTimer: number | null = null;
let disconnectStream: (() => void) | null = null;
let removeWindowListeners: (() => void) | null = null;

function parseUtcMs(value?: string): number | null {
  if (!value) return null;
  const hasZone = /(Z|[+-]\d{2}:?\d{2})$/i.test(value);
  const ms = Date.parse(hasZone ? value : `${value}Z`);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

function setRate(rate: number) {
  if (audio && Math.abs(audio.playbackRate - rate) > 0.0005) {
    audio.playbackRate = rate;
  }
}

function pauseAudio() {
  if (audio && !audio.paused) {
    ignorePauseUntilMs = performance.now() + PROGRAMMATIC_PAUSE_WINDOW_MS;
    audio.pause();
  }
  setRate(1);
}

function seekAudio(targetSec: number) {
  if (!audio) return;
  const lead = audio.paused ? 0 : seekLeadSec;
  const maxSec = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : Infinity;
  try {
    seekStartedMs = performance.now();
    audio.currentTime = Math.min(Math.max(targetSec + lead, 0), maxSec);
  } catch (err) {
    seekStartedMs = null;
    console.warn('Failed to seek audio:', err);
  }
}

export const useNowPlayingStore = defineStore('nowPlaying', {
  state: (): NowPlayingStoreState => ({
    state: {
      songTitle: 'No song playing',
      lastUpdate: '',
      startTime: '',
      currentPosition: 0,
      isPlaying: false
    },
    mappings: [],
    hasLoadedState: false,
    stateReceivedAtMs: 0,
    error: null,
    networkError: false,
    userInteracted: false,
    userPaused: false,
    sseConnected: false,
    clockOffsetMs: 0,
    clockRttMs: null,
    finishedPlayKey: '',
    startingSoonSec: 0,
    driftMs: null
  }),

  getters: {
    playKey: (s): string =>
      s.state.songFilename && s.state.startTime
        ? `${s.state.payload ?? s.state.songFilename}|${s.state.startTime}`
        : '',

    isActiveSong(): boolean {
      return !!this.playKey && this.state.isPlaying && this.finishedPlayKey !== this.playKey;
    },

    isStartingSoon(): boolean {
      return this.isActiveSong && this.startingSoonSec > 0;
    },

    isSynced: (s): boolean => s.driftMs !== null && Math.abs(s.driftMs) <= SYNCED_SEC * 1000,

    status(): PlaybackStatus {
      if (!this.hasLoadedState) return 'connecting';
      if (this.isActiveSong) return this.isStartingSoon ? 'starting' : 'playing';
      if (this.state.songFilename) return 'ended';
      return 'waiting';
    }
  },

  actions: {
    async start() {
      if (started) return;
      started = true;

      syncTimer = window.setInterval(() => this.syncTick(), SYNC_INTERVAL_MS);
      this.startPolling();

      disconnectStream = nowPlayingService.connectEventStream({
        onState: (state) => this.applyState(state),
        onConnectionChange: (connected) => this.setSseConnected(connected)
      });

      const onVisibilityChange = () => {
        if (document.visibilityState !== 'visible') return;
        this.loadState();
        this.calibrateClock(true);
        this.syncTick();
      };
      const onOnline = () => {
        this.loadState();
        this.calibrateClock(true);
      };
      const onOffline = () => {
        this.networkError = true;
      };
      document.addEventListener('visibilitychange', onVisibilityChange);
      window.addEventListener('online', onOnline);
      window.addEventListener('offline', onOffline);
      removeWindowListeners = () => {
        document.removeEventListener('visibilitychange', onVisibilityChange);
        window.removeEventListener('online', onOnline);
        window.removeEventListener('offline', onOffline);
      };

      clockTimer = window.setInterval(() => this.calibrateClock(), CLOCK_REFRESH_MS);

      await this.calibrateClock(true);
      await this.loadMappings();
    },

    stop() {
      started = false;
      if (syncTimer !== null) {
        clearInterval(syncTimer);
        syncTimer = null;
      }
      if (preRollTimer !== null) {
        clearTimeout(preRollTimer);
        preRollTimer = null;
      }
      if (clockTimer !== null) {
        clearInterval(clockTimer);
        clockTimer = null;
      }
      this.stopPolling();
      disconnectStream?.();
      disconnectStream = null;
      removeWindowListeners?.();
      removeWindowListeners = null;
      this.sseConnected = false;
    },

    attachAudioElement(element: HTMLAudioElement | null) {
      if (!element || element === audio) return;
      this.detachAudioElement();

      audio = element;
      audio.preload = 'auto';
      const pitchElement = audio as HTMLAudioElement & {
        preservesPitch?: boolean;
        webkitPreservesPitch?: boolean;
        mozPreservesPitch?: boolean;
      };
      pitchElement.preservesPitch = true;
      pitchElement.webkitPreservesPitch = true;
      pitchElement.mozPreservesPitch = true;

      const onPlay = () => {
        if (!playPending) {
          // Play pressed on the native controls counts as the autoplay interaction
          this.userInteracted = true;
          this.userPaused = false;
        }
        this.syncTick();
      };
      const onPause = () => {
        if (!audio || performance.now() < ignorePauseUntilMs || audio.ended || !this.isActiveSong) return;
        this.userPaused = true;
        this.driftMs = null;
        setRate(1);
      };
      const onEnded = () => {
        if (loadedPlayKey) this.finish(loadedPlayKey);
      };
      const onSeeked = () => {
        if (seekStartedMs !== null) {
          seekLeadSec = Math.min((performance.now() - seekStartedMs) / 1000, MAX_SEEK_LEAD_SEC);
          seekStartedMs = null;
        }
      };
      const onLoadedMetadata = () => this.syncTick();
      const onError = () => {
        const mediaError = audio?.error;
        const filename = this.state.songFilename || 'unknown';
        switch (mediaError?.code) {
          case MediaError.MEDIA_ERR_ABORTED:
            this.error = 'Audio loading aborted';
            break;
          case MediaError.MEDIA_ERR_NETWORK:
            this.error = 'Network error loading audio';
            break;
          case MediaError.MEDIA_ERR_DECODE:
            this.error = 'Audio decode error';
            break;
          case MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED:
            this.error = `Audio file not found: ${filename}`;
            break;
          default:
            this.error = `Failed to load audio: ${filename}`;
        }
        console.error('Audio error:', mediaError);
      };

      audio.addEventListener('play', onPlay);
      audio.addEventListener('pause', onPause);
      audio.addEventListener('ended', onEnded);
      audio.addEventListener('seeked', onSeeked);
      audio.addEventListener('loadedmetadata', onLoadedMetadata);
      audio.addEventListener('error', onError);
      const attached = audio;
      removeAudioListeners = () => {
        attached.removeEventListener('play', onPlay);
        attached.removeEventListener('pause', onPause);
        attached.removeEventListener('ended', onEnded);
        attached.removeEventListener('seeked', onSeeked);
        attached.removeEventListener('loadedmetadata', onLoadedMetadata);
        attached.removeEventListener('error', onError);
      };

      this.syncTick();
    },

    detachAudioElement() {
      pauseAudio();
      removeAudioListeners?.();
      removeAudioListeners = null;
      audio = null;
      loadedPlayKey = '';
      playPending = false;
      this.driftMs = null;
    },

    applyState(newState: NowPlayingState, receivedAtMs: number = Date.now()) {
      // SSE and polling can race; never let an older snapshot overwrite a newer one
      const incomingServerMs = parseUtcMs(newState.serverTimeUtc);
      const currentServerMs = parseUtcMs(this.state.serverTimeUtc);
      if (incomingServerMs !== null && currentServerMs !== null && incomingServerMs < currentServerMs) {
        return;
      }

      this.state = newState;
      this.stateReceivedAtMs = receivedAtMs;
      this.hasLoadedState = true;
      this.networkError = false;
      this.syncTick();

      // Startup calibration fails when the server is unreachable; retry as soon as it answers again
      if (this.clockRttMs === null && incomingServerMs !== null && Date.now() - clockAttemptedAtMs > CLOCK_RETRY_MS) {
        this.calibrateClock(true);
      }
    },

    async loadState() {
      try {
        this.applyState(await nowPlayingService.getState());
      } catch {
        this.networkError = true;
      }
    },

    async calibrateClock(force = false) {
      if (calibrating) return;
      calibrating = true;
      clockAttemptedAtMs = Date.now();
      try {
        let best: TimedStateSample | null = null;
        let latest: TimedStateSample | null = null;
        for (let i = 0; i < CLOCK_SAMPLE_COUNT; i++) {
          try {
            const sample = await nowPlayingService.getStateTimed();
            latest = sample;
            if (parseUtcMs(sample.state.serverTimeUtc) !== null && (!best || sample.rttMs < best.rttMs)) {
              best = sample;
            }
          } catch {
            this.networkError = true;
            break;
          }
        }

        if (best) {
          const previousRtt = this.clockRttMs;
          const stale = Date.now() - clockSampledAtMs > CLOCK_MAX_AGE_MS;
          if (force || stale || previousRtt === null || best.rttMs <= previousRtt * 1.5 + 20) {
            const serverMs = parseUtcMs(best.state.serverTimeUtc) as number;
            this.clockOffsetMs = serverMs - (best.clientSendMs + best.rttMs / 2);
            this.clockRttMs = best.rttMs;
            clockSampledAtMs = Date.now();
          }
        }

        if (latest) {
          this.applyState(latest.state, latest.clientReceiveMs);
        }
      } finally {
        calibrating = false;
      }
    },

    /**
     * Seconds into the song on the show clock; negative while the lights are still starting.
     * An action (not a getter) because it depends on Date.now(), which Pinia would cache.
     */
    showPositionSec(): number {
      const effectiveStartMs = parseUtcMs(this.state.effectiveStartTimeUtc);
      if (effectiveStartMs !== null) return (Date.now() + this.clockOffsetMs - effectiveStartMs) / 1000;
      // Older server without effectiveStartTimeUtc: extrapolate from the last reported position
      return this.state.currentPosition + (Date.now() - this.stateReceivedAtMs) / 1000;
    },

    effectiveDurationSec(): number {
      if (this.state.duration && this.state.duration > 0) return this.state.duration;
      const payload = this.state.payload?.toLowerCase();
      const mapping = payload ? this.mappings.find((m) => m.payload.toLowerCase() === payload) : undefined;
      if (mapping?.duration && mapping.duration > 0) return mapping.duration;
      if (audio && Number.isFinite(audio.duration) && audio.duration > 0) return audio.duration;
      return 0;
    },

    finish(playKey: string) {
      this.finishedPlayKey = playKey;
      pauseAudio();
      this.startingSoonSec = 0;
      this.driftMs = null;
    },

    loadSource(playKey: string, filename: string) {
      if (!audio) return;
      pauseAudio();
      loadedPlayKey = playKey;
      playPending = false;
      seekStartedMs = null;
      this.userPaused = false;
      this.error = null;
      this.driftMs = null;
      ignorePauseUntilMs = performance.now() + PROGRAMMATIC_PAUSE_WINDOW_MS;
      audio.src = nowPlayingService.getStreamUrl(filename);
      // load() also clears `ended`, so a replay of the same file is not mistaken for a finished one
      audio.load();
    },

    startPlayback(targetSec: number) {
      if (!audio || playPending) return;
      if (audio.readyState >= 1 && Math.abs(targetSec - audio.currentTime) > HARD_SEEK_SEC) {
        seekAudio(targetSec);
      }
      setRate(1);
      playPending = true;
      audio
        .play()
        .then(() => {
          playPending = false;
        })
        .catch((err: DOMException) => {
          playPending = false;
          if (err.name === 'NotAllowedError') {
            this.userInteracted = false;
          } else if (err.name !== 'AbortError') {
            console.error('Play error:', err);
            this.error = 'Failed to play audio';
          }
        });
    },

    syncTick() {
      const playKey = this.playKey;
      if (!playKey || this.finishedPlayKey === playKey) {
        pauseAudio();
        this.startingSoonSec = 0;
        this.driftMs = null;
        return;
      }

      if (!this.state.isPlaying) {
        this.finish(playKey);
        return;
      }

      if (!audio) return;
      if (loadedPlayKey !== playKey && this.state.songFilename) {
        this.loadSource(playKey, this.state.songFilename);
      }

      let targetSec = this.showPositionSec();
      if (parseUtcMs(this.state.effectiveStartTimeUtc) !== null) {
        const rawElapsedSec = targetSec;
        if (rawElapsedSec < 0) {
          // Lights are still starting: hold the audio at 0 so it starts with them
          const remaining = Math.ceil(-rawElapsedSec);
          if (this.startingSoonSec !== remaining) this.startingSoonSec = remaining;
          pauseAudio();
          if (audio.readyState >= 1 && audio.currentTime !== 0) seekAudio(0);
          this.driftMs = null;
          // The sync interval alone could start up to one tick late
          const remainingMs = -rawElapsedSec * 1000;
          if (remainingMs <= SYNC_INTERVAL_MS && preRollTimer === null) {
            preRollTimer = window.setTimeout(() => {
              preRollTimer = null;
              this.syncTick();
            }, remainingMs);
          }
          return;
        }
      }
      if (this.startingSoonSec !== 0) this.startingSoonSec = 0;

      const durationSec = this.effectiveDurationSec();
      targetSec = Math.max(0, durationSec > 0 ? Math.min(targetSec, durationSec) : targetSec);

      if (audio.ended || (durationSec > 0 && targetSec >= durationSec - END_GUARD_SEC)) {
        this.finish(playKey);
        return;
      }

      if (!this.userInteracted || this.userPaused) {
        this.driftMs = null;
        return;
      }

      if (audio.paused) {
        this.startPlayback(targetSec);
        return;
      }

      if (audio.readyState < 2 || audio.seeking) return;

      const driftSec = targetSec - audio.currentTime;
      const driftMs = Math.round(driftSec * 100) * 10;
      if (this.driftMs !== driftMs) this.driftMs = driftMs;

      const absDrift = Math.abs(driftSec);
      if (absDrift > HARD_SEEK_SEC) {
        seekAudio(targetSec);
        setRate(1);
      } else if (absDrift > NUDGE_SEC) {
        setRate(Math.max(MIN_RATE, Math.min(MAX_RATE, 1 + driftSec * NUDGE_GAIN)));
      } else {
        setRate(1);
      }
    },

    async loadMappings() {
      try {
        this.mappings = await nowPlayingService.getMappings();
      } catch (error: any) {
        console.error('Failed to load mappings:', error);
      }
    },

    async updateMappings(mappings: SongMapping[]) {
      try {
        await nowPlayingService.updateMappings(mappings);
        this.mappings = mappings;
      } catch (error: any) {
        this.error = error.message || 'Failed to update mappings';
        throw error;
      }
    },

    setSseConnected(connected: boolean) {
      this.sseConnected = connected;
      if (connected) {
        this.stopPolling();
      } else {
        this.startPolling();
      }
    },

    startPolling() {
      if (pollTimer !== null) return;
      pollTimer = window.setInterval(() => {
        this.loadState();
      }, POLL_INTERVAL_MS);
    },

    stopPolling() {
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    },

    markUserInteracted() {
      this.userInteracted = true;
    },

    enableAudio() {
      this.userInteracted = true;
      this.userPaused = false;
      if (audio && audio.paused && this.isStartingSoon) {
        this.unlockAudio();
        return;
      }
      // Runs synchronously inside the click so iOS accepts the play() call
      this.syncTick();
    },

    // iOS only allows later timer-driven play() if play() was first called inside a user gesture
    unlockAudio() {
      if (!audio) return;
      const element = audio;
      element.muted = true;
      playPending = true;
      element
        .play()
        .then(() => {
          ignorePauseUntilMs = performance.now() + PROGRAMMATIC_PAUSE_WINDOW_MS;
          element.pause();
          element.currentTime = 0;
        })
        .catch(() => {})
        .finally(() => {
          element.muted = false;
          playPending = false;
          this.syncTick();
        });
    }
  }
});
