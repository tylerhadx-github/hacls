<template>
  <div class="now-playing-container">
    <div v-if="store.networkError" class="network-banner" role="status">
      ⚠️ Connection lost — reconnecting…
      <span v-if="store.isActiveSong">Audio keeps playing on schedule.</span>
    </div>

    <section class="house-card" aria-label="3D house preview">
      <HousePreview
        :lights="houseLights"
        :light-states="houseStates"
        @visible-change="houseOnScreen = $event"
      />
    </section>

    <div class="now-playing-card">
      <h2>🎵 Now Playing</h2>

      <div v-if="status === 'connecting'" class="no-song">
        <p>Connecting to the show…</p>
      </div>

      <div v-else-if="status === 'waiting'" class="no-song">
        <p>Waiting for show to start...</p>
        <p class="hint">Music starts here automatically when the lights begin.</p>
      </div>

      <div v-else class="song-display">
        <div v-if="status === 'ended'" class="song-label">Last song</div>
        <div class="song-title" :class="{ ended: status === 'ended' }">{{ state.songTitle }}</div>
        <div v-if="state.payload && status !== 'ended'" class="payload-badge">
          Payload: {{ state.payload }}
        </div>

        <div class="badges">
          <span v-if="status === 'starting'" class="status-badge starting">
            💡 Starting Lights... {{ store.startingSoonSec }}s
          </span>
          <template v-else-if="status === 'playing'">
            <span class="status-badge playing">▶ Playing</span>
            <span
              v-if="store.driftMs !== null"
              class="status-badge"
              :class="store.isSynced ? 'synced' : 'syncing'"
              :title="`Offset from show clock: ${store.driftMs} ms`"
            >
              {{ store.isSynced ? '✓ Synced' : '⟳ Syncing...' }}
            </span>
          </template>
          <span v-else class="status-badge ended">⏹ Song Ended — Waiting for next song...</span>
        </div>

        <div v-if="showEnablePrompt" class="audio-enable-prompt">
          <button type="button" class="enable-audio-button" @click="store.enableAudio()">
            🔊 {{ store.userPaused ? 'Resume Synced Audio' : 'Enable Audio Playback' }}
          </button>
          <p class="enable-hint">
            {{ status === 'starting' ? 'Audio will start together with the lights' : 'Tap to play audio in sync with the lights' }}
          </p>
        </div>
      </div>

      <div v-show="store.isActiveSong" class="audio-controls">
        <audio
          ref="audioElement"
          preload="auto"
          controls
          class="audio-player"
          @click="store.markUserInteracted()"
        ></audio>
      </div>

      <div class="connection-row">
        <span class="connection-dot" :class="connectionClass"></span>
        {{ connectionLabel }}
      </div>
    </div>

    <div v-if="error" class="error">
      {{ error }}
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, h, ref, shallowRef, onMounted, onUnmounted } from 'vue';
import { useNowPlayingStore } from '../stores/nowPlayingStore';
import { buildDefaultHouseLights, type Light3dStates } from '../services/houseAnchors3d';
import { buildDemoLightStates } from '../services/houseLightStates';

const HOUSE_NOTICE_STYLE = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  height: 'var(--house-h, 320px)',
  minHeight: '200px',
  padding: '24px',
  textAlign: 'center',
  borderRadius: '12px',
  background: '#070b18',
  border: '1px solid rgba(255, 255, 255, 0.08)',
  color: '#c8d0e0',
  fontSize: '14px'
};

const HOUSE_IDLE_TIMEOUT_MS = 2000;
const HOUSE_IDLE_FALLBACK_MS = 1500;

/** Resolves when the browser is idle, so the 3D chunk does not compete with the MP3 download. */
function whenBrowserIdle(): Promise<void> {
  return new Promise(resolve => {
    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(() => resolve(), { timeout: HOUSE_IDLE_TIMEOUT_MS });
    } else {
      window.setTimeout(resolve, HOUSE_IDLE_FALLBACK_MS);
    }
  });
}

// three.js is a separate chunk: load it lazily, and only once the browser is idle,
// so the audio UI and the MP3 are never blocked by it
const HousePreview = defineAsyncComponent({
  loader: () => whenBrowserIdle().then(() => import('./HousePreview.vue')),
  loadingComponent: () => h('div', { style: HOUSE_NOTICE_STYLE, role: 'status' }, 'Loading 3D house…'),
  errorComponent: () =>
    h('div', { style: HOUSE_NOTICE_STYLE, role: 'alert' }, '3D preview unavailable. The show and audio still work.'),
  delay: 0,
  timeout: 30000
});

const store = useNowPlayingStore();

// --- house preview driver: pure function of the server-reported song position ---
const HOUSE_TICK_MS = 33;
const DARK_STATES: Light3dStates = {}; // a fixture with no state renders dark

const houseLights = computed(() => buildDefaultHouseLights());
const houseStates = shallowRef<Light3dStates>(DARK_STATES);
let houseTimer: number | null = null;
let houseOnScreen = true; // updated by HousePreview's IntersectionObserver; not reactive on purpose

function houseTick() {
  if (document.hidden || !houseOnScreen) return;
  let next = DARK_STATES;
  if (store.hasLoadedState && store.isActiveSong) {
    const position = store.showPositionSec();
    const duration = store.effectiveDurationSec();
    if (position >= 0 && (duration <= 0 || position < duration)) {
      next = buildDemoLightStates(position, houseLights.value);
    }
  }
  if (next !== houseStates.value) houseStates.value = next;
}
const audioElement = ref<HTMLAudioElement | null>(null);

const state = computed(() => store.state);
const status = computed(() => store.status);
const error = computed(() => store.error);
const showEnablePrompt = computed(
  () => store.isActiveSong && (!store.userInteracted || store.userPaused)
);
const connectionClass = computed(() => {
  if (store.networkError) return 'offline';
  return store.sseConnected ? 'live' : 'polling';
});
const connectionLabel = computed(() => {
  if (store.networkError) return 'Offline';
  return store.sseConnected ? 'Live' : 'Polling';
});

onMounted(() => {
  store.attachAudioElement(audioElement.value);
  store.start();
  houseTimer = window.setInterval(houseTick, HOUSE_TICK_MS);
});

onUnmounted(() => {
  if (houseTimer !== null) {
    clearInterval(houseTimer);
    houseTimer = null;
  }
  store.stop();
  store.detachAudioElement();
});
</script>

<style scoped>
.now-playing-container {
  padding: 20px;
  max-width: 800px;
  margin: 0 auto;
}

.house-card {
  --house-h: 320px;
  margin-bottom: 20px;
  padding: 12px 12px 8px;
  background: #0b1020;
  border-radius: 12px;
  box-shadow: 0 4px 20px rgba(0,0,0,0.2);
}

.network-banner {
  margin-bottom: 15px;
  padding: 12px 15px;
  background: #fff3e0;
  color: #e65100;
  border-radius: 8px;
  text-align: center;
  font-size: 0.95em;
}

.now-playing-card {
  background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
  color: white;
  padding: 30px;
  border-radius: 12px;
  box-shadow: 0 4px 20px rgba(0,0,0,0.2);
}

.now-playing-card h2 {
  margin: 0 0 20px 0;
  font-size: 2em;
  text-align: center;
}

.song-display {
  text-align: center;
}

.song-label {
  font-size: 0.85em;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  opacity: 0.75;
  margin-bottom: 4px;
}

.song-title {
  font-size: 1.8em;
  font-weight: bold;
  margin-bottom: 15px;
  text-shadow: 2px 2px 4px rgba(0,0,0,0.3);
  overflow-wrap: anywhere;
}

.song-title.ended {
  opacity: 0.8;
}

.payload-badge {
  display: inline-block;
  padding: 6px 12px;
  background: rgba(255,255,255,0.2);
  border-radius: 20px;
  font-size: 0.9em;
  margin-bottom: 10px;
  backdrop-filter: blur(10px);
}

.badges {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px;
  margin-bottom: 20px;
}

.status-badge {
  display: inline-block;
  padding: 6px 12px;
  border-radius: 20px;
  font-size: 0.9em;
  backdrop-filter: blur(10px);
  color: #fff;
}

.status-badge.playing {
  background: rgba(76, 175, 80, 0.3);
}

.status-badge.starting {
  background: rgba(255, 193, 7, 0.35);
}

.status-badge.synced {
  background: rgba(76, 175, 80, 0.2);
}

.status-badge.syncing {
  background: rgba(255, 152, 0, 0.3);
}

.status-badge.ended {
  background: rgba(255, 255, 255, 0.15);
}

.audio-controls {
  margin-top: 20px;
}

.audio-player {
  width: 100%;
  margin-top: 10px;
}

.connection-row {
  margin-top: 20px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  font-size: 0.85em;
  opacity: 0.85;
}

.connection-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #ffc107;
}

.connection-dot.live {
  background: #69f0ae;
}

.connection-dot.offline {
  background: #ff5252;
}

.no-song {
  text-align: center;
  padding: 40px 20px;
}

.no-song p {
  margin: 10px 0;
  font-size: 1.1em;
}

.hint {
  font-size: 0.9em;
  opacity: 0.8;
  font-style: italic;
}

.error {
  margin-top: 20px;
  padding: 15px;
  background: #ffebee;
  color: #c62828;
  border-radius: 8px;
  text-align: center;
}

.audio-enable-prompt {
  margin: 20px 0;
  text-align: center;
  padding: 20px;
  background: rgba(255, 255, 255, 0.1);
  border-radius: 8px;
}

.enable-audio-button {
  background: rgba(255, 255, 255, 0.2);
  border: 2px solid rgba(255, 255, 255, 0.3);
  color: white;
  padding: 12px 24px;
  border-radius: 8px;
  font-size: 1.1em;
  cursor: pointer;
  transition: all 0.3s ease;
  backdrop-filter: blur(10px);
}

.enable-audio-button:hover {
  background: rgba(255, 255, 255, 0.3);
  border-color: rgba(255, 255, 255, 0.5);
  transform: scale(1.05);
}

.enable-hint {
  margin-top: 10px;
  font-size: 0.9em;
  opacity: 0.8;
  font-style: italic;
}

@media (max-width: 700px) {
  .house-card {
    --house-h: 220px;
  }
}

@media (max-width: 420px) {
  .now-playing-container {
    padding: 0;
  }

  .house-card {
    padding: 6px 6px 4px;
    margin-bottom: 12px;
    border-radius: 8px;
  }

  .now-playing-card {
    padding: 20px 16px;
  }

  .now-playing-card h2 {
    font-size: 1.5em;
    margin-bottom: 14px;
  }

  .song-title {
    font-size: 1.4em;
  }

  .no-song {
    padding: 24px 8px;
  }

  .audio-enable-prompt {
    padding: 14px 10px;
  }

  .enable-audio-button {
    width: 100%;
    padding: 12px 14px;
  }
}
</style>
