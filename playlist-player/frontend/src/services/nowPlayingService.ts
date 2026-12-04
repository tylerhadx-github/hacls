import axios from 'axios';
import type { NowPlayingState, SongMapping } from '../types/models';

const API_BASE_URL = '/api';
const EVENTS_URL = `${API_BASE_URL}/nowplaying/events`;

// The server sends a heartbeat about every 5 s, so a silent stream for this long is treated as dead
const STREAM_STALE_MS = 15000;
const STREAM_WATCHDOG_MS = 5000;
const RECONNECT_BASE_MS = 2000;
const RECONNECT_MAX_MS = 30000;

export interface TimedStateSample {
  state: NowPlayingState;
  clientSendMs: number;
  clientReceiveMs: number;
  rttMs: number;
}

export interface EventStreamHandlers {
  onState: (state: NowPlayingState) => void;
  onConnectionChange: (connected: boolean) => void;
}

export const nowPlayingService = {
  async getState(): Promise<NowPlayingState> {
    try {
      const response = await axios.get<NowPlayingState>(`${API_BASE_URL}/nowplaying/state`);
      return response.data;
    } catch (error: any) {
      console.error('API Error in getState:', error);
      throw error;
    }
  },

  async getStateTimed(): Promise<TimedStateSample> {
    try {
      const clientSendMs = Date.now();
      const sendPerfMs = performance.now();
      const response = await axios.get<NowPlayingState>(`${API_BASE_URL}/nowplaying/state`, {
        headers: { 'Cache-Control': 'no-cache' }
      });
      const rttMs = performance.now() - sendPerfMs;
      return { state: response.data, clientSendMs, clientReceiveMs: clientSendMs + rttMs, rttMs };
    } catch (error: any) {
      console.error('API Error in getStateTimed:', error);
      throw error;
    }
  },

  connectEventStream(handlers: EventStreamHandlers): () => void {
    if (typeof EventSource === 'undefined') {
      handlers.onConnectionChange(false);
      return () => {};
    }

    let source: EventSource | null = null;
    let connected = false;
    let closed = false;
    let reconnectTimer: number | undefined;
    let lastMessageMs = Date.now();
    let retryDelayMs = RECONNECT_BASE_MS;

    const setConnected = (value: boolean) => {
      if (connected === value) return;
      connected = value;
      handlers.onConnectionChange(value);
    };

    const handleMessage = (event: MessageEvent<string>) => {
      let state: NowPlayingState;
      try {
        state = JSON.parse(event.data) as NowPlayingState;
      } catch (error) {
        console.warn('Ignoring malformed now-playing event:', error);
        return;
      }
      lastMessageMs = Date.now();
      retryDelayMs = RECONNECT_BASE_MS;
      setConnected(true);
      handlers.onState(state);
    };

    const scheduleReconnect = () => {
      if (closed || reconnectTimer !== undefined) return;
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = undefined;
        open();
      }, retryDelayMs);
      retryDelayMs = Math.min(retryDelayMs * 2, RECONNECT_MAX_MS);
    };

    const open = () => {
      if (closed) return;
      source?.close();
      lastMessageMs = Date.now();
      const eventSource = new EventSource(EVENTS_URL);
      source = eventSource;
      eventSource.addEventListener('state', handleMessage as EventListener);
      eventSource.onmessage = handleMessage;
      eventSource.onerror = () => {
        setConnected(false);
        // The browser retries on its own unless the stream is CLOSED (non-200 or wrong content type)
        if (eventSource.readyState === EventSource.CLOSED) {
          scheduleReconnect();
        }
      };
    };

    const watchdogTimer = window.setInterval(() => {
      if (closed || Date.now() - lastMessageMs <= STREAM_STALE_MS) return;
      setConnected(false);
      source?.close();
      source = null;
      scheduleReconnect();
    }, STREAM_WATCHDOG_MS);

    open();

    return () => {
      closed = true;
      window.clearInterval(watchdogTimer);
      if (reconnectTimer !== undefined) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
      source?.close();
      source = null;
    };
  },

  async getMappings(): Promise<SongMapping[]> {
    try {
      const response = await axios.get<SongMapping[]>(`${API_BASE_URL}/nowplaying/mappings`);
      return response.data;
    } catch (error: any) {
      console.error('API Error in getMappings:', error);
      throw error;
    }
  },

  async updateMappings(mappings: SongMapping[]): Promise<void> {
    try {
      await axios.post(`${API_BASE_URL}/nowplaying/mappings`, mappings);
    } catch (error: any) {
      console.error('API Error in updateMappings:', error);
      throw error;
    }
  },

  getStreamUrl(filename?: string): string {
    if (!filename) return '';
    return `${API_BASE_URL}/stream/${encodeURIComponent(filename)}`;
  },

  getCurrentStreamUrl(): string {
    return `${API_BASE_URL}/stream/current`;
  }
};
