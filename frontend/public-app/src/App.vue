<template>
  <main class="page">
    <header class="hero">
      <p class="eyebrow">Christmas light show</p>
      <h1>Now Playing</h1>
    </header>

    <section class="house-card" aria-label="3D house preview">
      <HousePreview
        :lights="houseLights"
        :light-states="houseStates"
        @visible-change="onHouseVisible"
      />
    </section>

    <section class="card" aria-live="polite">
      <p v-if="!visitorToken" class="muted">This visitor page needs the link from HACLS Settings.</p>
      <p v-else-if="status === 'connecting'" class="muted">Connecting…</p>
      <p v-else-if="status === 'waiting'" class="muted">Waiting for the show to start.</p>
      <template v-else>
        <p v-if="status === 'ended'" class="label">Last song</p>
        <h2 :class="{ ended: status === 'ended' }">{{ state.songTitle || 'Untitled' }}</h2>
        <p v-if="status === 'playing'" class="badge playing">▶ Playing</p>
        <p v-else-if="status === 'ended'" class="badge ended">⏹ Song ended — waiting for the next one</p>
        <div v-if="status === 'playing'" class="progress" aria-hidden="true">
          <div class="bar" :style="{ width: progressPct + '%' }"></div>
        </div>
        <p v-if="status === 'playing'" class="time">
          {{ formatTime(displayPosition) }}
          <template v-if="state.duration"> / {{ formatTime(state.duration) }}</template>
        </p>
      </template>
    </section>

    <section v-if="audioAllowed && isActiveSong" class="audio-card">
      <button v-if="!audioEnabled" type="button" @click="enableAudio">🔊 Enable Audio Playback</button>
      <p v-else-if="status === 'ended'" class="muted">Audio stopped for the finished song.</p>
      <audio
        v-show="audioEnabled && status === 'playing'"
        ref="audioEl"
        controls
        preload="auto"
        class="player"
        @play="onUserPlay"
      ></audio>
      <p v-if="audioError" class="error">{{ audioError }}</p>
    </section>
    <p v-else-if="!audioAllowed" class="muted tip">Audio is off for visitors (operator setting).</p>

    <p class="connection" :class="networkError ? 'offline' : 'live'">
      {{ networkError ? 'Offline — retrying…' : 'Live · polling' }}
    </p>
  </main>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, h, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue';
import { buildDefaultHouseLights, type Light3dStates } from '@designer/services/houseAnchors3d';
import { buildDemoLightStates } from '@designer/services/houseLightStates';

interface PublicNowPlaying {
  payload?: string | null;
  songFilename?: string | null;
  songTitle?: string;
  isPlaying?: boolean;
  currentPosition?: number;
  duration?: number;
  lastUpdate?: string;
  startTime?: string;
  effectiveStartTimeUtc?: string;
  serverTimeUtc?: string;
  audioServing?: string;
}

type Status = 'connecting' | 'waiting' | 'playing' | 'ended';

const POLL_MS = 2000;
const visitorToken = new URLSearchParams(window.location.search).get('token') || '';
const END_GUARD_SEC = 0.12;
const HOUSE_TICK_MS = 33;
const HOUSE_IDLE_TIMEOUT_MS = 2000;
const HOUSE_IDLE_FALLBACK_MS = 1500;
const DARK_STATES: Light3dStates = {};

const HOUSE_NOTICE_STYLE = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  height: 'var(--house-h, 320px)',
  minHeight: '200px',
  padding: '24px',
  textAlign: 'center' as const,
  borderRadius: '12px',
  background: '#070b18',
  border: '1px solid rgba(255, 255, 255, 0.08)',
  color: '#c8d0e0',
  fontSize: '14px',
};

/** Defer the three.js chunk so audio/UI are not blocked by the house download. */
function whenBrowserIdle(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(() => resolve(), { timeout: HOUSE_IDLE_TIMEOUT_MS });
    } else {
      window.setTimeout(resolve, HOUSE_IDLE_FALLBACK_MS);
    }
  });
}

function houseNotice(role: 'status' | 'alert', message: string) {
  return () => h('div', { style: HOUSE_NOTICE_STYLE, role }, message);
}

const HousePreview = defineAsyncComponent({
  loader: () => whenBrowserIdle().then(() => import('./HousePreview.vue')),
  loadingComponent: houseNotice('status', 'Loading 3D house…'),
  errorComponent: houseNotice(
    'alert',
    '3D preview unavailable. The show and audio still work.',
  ),
  delay: 0,
  timeout: 30000,
});

const state = ref<PublicNowPlaying>({
  songTitle: 'No song playing',
  isPlaying: false,
  currentPosition: 0,
});
const hasLoaded = ref(false);
const networkError = ref(false);
const audioServing = ref('off');
const audioEnabled = ref(false);
const audioError = ref('');
const finishedPlayKey = ref('');
const audioEl = ref<HTMLAudioElement | null>(null);
const polledAt = ref(0);
const tickNow = ref(0);

const houseLights = buildDefaultHouseLights();
const houseStates = shallowRef<Light3dStates>(DARK_STATES);
let houseOnScreen = true;
let houseTimer: number | null = null;

let pollTimer: number | null = null;
let tickTimer: number | null = null;
let loadedPlayKey = '';

const parseUtcMs = (value?: string | null): number | null => {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};

/** Show-clock seconds for the demo house (prefer effective start, else polled position). */
const showPositionSec = computed(() => {
  const effectiveStartMs = parseUtcMs(state.value.effectiveStartTimeUtc);
  if (effectiveStartMs !== null) {
    const serverMs = parseUtcMs(state.value.serverTimeUtc);
    const offset = serverMs !== null ? serverMs - Date.now() : 0;
    return (Date.now() + offset - effectiveStartMs) / 1000;
  }
  return displayPosition.value;
});

function demoHouseStates(): Light3dStates {
  if (!hasLoaded.value || !isActiveSong.value) return DARK_STATES;
  const position = showPositionSec.value;
  const duration = state.value.duration ?? 0;
  if (position < 0 || (duration > 0 && position >= duration)) return DARK_STATES;
  return buildDemoLightStates(position, houseLights);
}

function houseTick(): void {
  if (document.hidden || !houseOnScreen) return;
  const next = demoHouseStates();
  if (next !== houseStates.value) houseStates.value = next;
}

function onHouseVisible(visible: boolean): void {
  houseOnScreen = visible;
}

const playKey = computed(() => {
  const s = state.value;
  if (!s.songFilename || !s.startTime) return '';
  return `${s.payload ?? s.songFilename}|${s.startTime}`;
});

const isActiveSong = computed(
  () => !!playKey.value && !!state.value.isPlaying && finishedPlayKey.value !== playKey.value
);

const displayPosition = computed(() => {
  const base = state.value.currentPosition ?? 0;
  if (!isActiveSong.value || !polledAt.value) return base;
  const elapsed = (tickNow.value - polledAt.value) / 1000;
  const duration = state.value.duration ?? 0;
  const next = base + Math.max(0, elapsed);
  if (duration > 0) return Math.min(next, duration);
  return next;
});

const status = computed<Status>(() => {
  if (!hasLoaded.value) return 'connecting';
  if (isActiveSong.value) {
    const duration = state.value.duration ?? 0;
    if (duration > 0 && displayPosition.value >= duration - END_GUARD_SEC) return 'ended';
    return 'playing';
  }
  if (state.value.songFilename) return 'ended';
  return 'waiting';
});

const progressPct = computed(() => {
  const duration = state.value.duration ?? 0;
  if (duration <= 0) return 0;
  return Math.min(100, (displayPosition.value / duration) * 100);
});

const audioAllowed = computed(() => audioServing.value === 'lan_only' || audioServing.value === 'public_ok');

const formatTime = (sec: number) => {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

const fetchState = async () => {
  try {
    if (!visitorToken) throw new Error('Missing visitor token');
    const res = await fetch(`/api/hacls/public/${encodeURIComponent(visitorToken)}/nowplaying`, {
      credentials: 'same-origin',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as PublicNowPlaying;
    state.value = data;
    if (typeof data.audioServing === 'string') audioServing.value = data.audioServing;
    hasLoaded.value = true;
    networkError.value = false;
    polledAt.value = performance.now();
    tickNow.value = polledAt.value;

    const key = data.songFilename && data.startTime ? `${data.payload ?? data.songFilename}|${data.startTime}` : '';
    if (key && data.isPlaying === false) finishedPlayKey.value = key;
    if (key && data.duration && (data.currentPosition ?? 0) >= data.duration - END_GUARD_SEC) {
      finishedPlayKey.value = key;
    }
  } catch {
    networkError.value = true;
  }
};

const audioUrlFor = (filename: string) =>
  `/api/hacls/public/${encodeURIComponent(visitorToken)}/audio/${encodeURIComponent(filename.replace(/^.*[/\\]/, ''))}`;

const syncAudio = async () => {
  const el = audioEl.value;
  if (!el || !audioEnabled.value) return;
  if (status.value === 'ended' || !isActiveSong.value) {
    if (!el.paused) el.pause();
    return;
  }
  const filename = state.value.songFilename;
  if (!filename) return;
  const key = playKey.value;
  if (key !== loadedPlayKey) {
    loadedPlayKey = key;
    audioError.value = '';
    el.src = audioUrlFor(filename);
    try {
      await el.play();
    } catch (err) {
      audioError.value = err instanceof Error ? err.message : 'Could not start audio.';
    }
  }
  const target = displayPosition.value;
  if (Number.isFinite(el.duration) && el.duration > 0 && target >= el.duration - END_GUARD_SEC) {
    el.pause();
    finishedPlayKey.value = key;
    return;
  }
  if (Math.abs(el.currentTime - target) > 0.35) {
    try {
      el.currentTime = Math.max(0, target);
    } catch {
      // ignore seek errors
    }
  }
};

const enableAudio = async () => {
  audioEnabled.value = true;
  audioError.value = '';
  await syncAudio();
};

const onUserPlay = () => {
  audioEnabled.value = true;
};

watch([status, playKey, audioEnabled], () => {
  void syncAudio();
});

onMounted(() => {
  if (visitorToken) {
    void fetchState();
    pollTimer = window.setInterval(() => void fetchState(), POLL_MS);
  } else {
    hasLoaded.value = true;
  }
  tickTimer = window.setInterval(() => {
    tickNow.value = performance.now();
  }, 250);
  houseTimer = window.setInterval(houseTick, HOUSE_TICK_MS);
});

onUnmounted(() => {
  if (pollTimer !== null) clearInterval(pollTimer);
  if (tickTimer !== null) clearInterval(tickTimer);
  if (houseTimer !== null) clearInterval(houseTimer);
});
</script>

<style scoped>
.page {
  max-width: 800px;
  margin: 0 auto;
  padding: 32px 16px 48px;
}
.hero {
  text-align: center;
  margin-bottom: 28px;
}
.eyebrow {
  text-transform: uppercase;
  letter-spacing: 0.12em;
  font-size: 12px;
  color: #8fa0bc;
  margin-bottom: 8px;
}
h1 {
  font-size: 2rem;
  font-weight: 700;
}
.house-card {
  --house-h: 320px;
  margin-bottom: 20px;
  padding: 12px 12px 8px;
  background: #0b1020;
  border-radius: 12px;
  border: 1px solid rgba(255, 255, 255, 0.08);
}
.card,
.audio-card {
  background: rgba(255, 255, 255, 0.05);
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 14px;
  padding: 22px 20px;
  margin-bottom: 16px;
}
h2 {
  font-size: 1.5rem;
  margin: 4px 0 12px;
}
h2.ended {
  opacity: 0.7;
}
.label {
  font-size: 12px;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: #8fa0bc;
}
.badge {
  display: inline-block;
  font-size: 13px;
  padding: 4px 10px;
  border-radius: 999px;
  margin-bottom: 12px;
}
.badge.playing {
  background: rgba(46, 204, 113, 0.2);
  color: #8ff0b6;
}
.badge.ended {
  background: rgba(255, 255, 255, 0.08);
  color: #c0c8d8;
}
.progress {
  height: 6px;
  background: rgba(255, 255, 255, 0.08);
  border-radius: 999px;
  overflow: hidden;
  margin: 8px 0;
}
.bar {
  height: 100%;
  background: #2f6fed;
}
.time {
  font-size: 13px;
  color: #a8b4c8;
}
.muted {
  color: #9aa6ba;
}
.tip {
  text-align: center;
  font-size: 13px;
  margin-bottom: 12px;
}
.player {
  width: 100%;
  margin-top: 12px;
}
.error {
  color: #ffb4ac;
  font-size: 13px;
  margin-top: 8px;
}
.connection {
  text-align: center;
  font-size: 12px;
  margin-top: 8px;
}
.connection.live {
  color: #8ff0b6;
}
.connection.offline {
  color: #ffcc80;
}

@media (max-width: 700px) {
  .house-card {
    --house-h: 220px;
  }
}

@media (max-width: 420px) {
  .page {
    padding: 20px 8px 40px;
  }

  .house-card {
    padding: 6px 6px 4px;
    margin-bottom: 12px;
    border-radius: 8px;
  }
}
</style>
