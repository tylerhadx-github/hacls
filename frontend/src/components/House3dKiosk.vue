<template>
  <div class="kiosk" :class="{ embedded }">
    <HousePreview3D
      ref="house"
      class="kiosk-scene"
      :lights="kioskLights"
      :light-states="states"
      toolbar="none"
      height="100%"
      :persist-garage-side="false"
      hud-placement="bottom"
      @adjust-light="lightsStore.adjustLight3d($event.lightId, $event)"
      @asset-removed="lightsStore.resetLightsForAnchor($event)"
    />

    <div class="kiosk-bar" :class="{ collapsed }">
      <button class="bar-toggle" :title="collapsed ? 'Show controls' : 'Hide controls'" @click="collapsed = !collapsed">
        {{ collapsed ? '☰' : '✕' }}
      </button>
      <template v-if="!collapsed">
        <div class="bar-group" role="group" aria-label="Camera presets">
          <button
            v-for="preset in presets"
            :key="preset.id"
            class="bar-button"
            @click="house?.setCameraPreset(preset.id)"
          >
            {{ preset.short }}
          </button>
          <button class="bar-button" @click="house?.toggleGarageSide()">↔️ Flip</button>
          <button
            class="bar-button"
            :class="{ active: house?.moveMode }"
            :aria-pressed="!!house?.moveMode"
            title="Drag fixtures, trees and strip points to match your house"
            @click="house?.toggleMoveMode()"
          >
            ✋ Move / Adjust
          </button>
        </div>
        <div class="bar-group" role="group" aria-label="Data source">
          <button class="bar-button" :class="{ active: mode === 'live' }" @click="setMode('live')">Live HA State</button>
          <button class="bar-button" :class="{ active: mode === 'demo' }" @click="setMode('demo')">Demo Show Preview</button>
        </div>
        <button v-if="!SESSION_MODE" class="bar-button" @click="showHaModal = true">⚙️ HA Connection</button>
      </template>
      <span class="status" :class="status.kind" :title="status.message">
        <span class="dot"></span>{{ status.short }}
      </span>
    </div>

    <div v-if="showNowPlaying" class="now-playing" role="status" aria-live="off">
      <template v-if="nowPlaying?.isPlaying">
        <div class="np-title">♪ {{ nowPlaying.title }}</div>
        <div class="np-progress" :aria-label="`${nowPlaying.title} progress`">
          <div class="np-fill" :style="{ width: progressPercent + '%' }"></div>
        </div>
        <div class="np-time">
          {{ formatClock(nowPlaying.position) }}<template v-if="nowPlaying.duration > 0"> / {{ formatClock(nowPlaying.duration) }}</template>
        </div>
      </template>
      <div v-else class="np-idle">Nothing playing right now</div>
    </div>

    <template v-if="!house?.moveMode">
      <div v-if="mode === 'live' && !haConfigured" class="kiosk-banner" :class="{ 'with-np': showNowPlaying }">
        Home Assistant is not configured — showing the demo. Use “⚙️ HA Connection” to add the URL and token.
      </div>
      <div v-else-if="effectiveMode === 'live' && status.kind === 'error'" class="kiosk-banner error-banner" :class="{ 'with-np': showNowPlaying }">
        {{ status.message }} {{ liveStates ? 'Showing the last known state.' : 'Lights are shown off until it responds.' }}
      </div>
      <div
        v-else-if="effectiveMode === 'live' && usingDiscoveredLights"
        class="kiosk-banner"
        :class="{ 'with-np': showNowPlaying }"
      >
        Showing your Home Assistant lights on the house. Use Move / Adjust to place fixtures, or save lights in the Designer tab for a lasting layout.
      </div>
    </template>

    <HaConnectionModal v-if="showHaModal" @close="showHaModal = false" @saved="onHaSaved" />
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { useLightsStore } from '../stores/lightsStore';
import { isHaConfigured, useHaLiveLightStates } from '../composables/useHaLiveLightStates';
import { buildDemoLightStates, haStatesToLight3dStates } from '../services/houseLightStates';
import {
  buildDefaultHouseLights,
  lightsFromHaEntities,
  type GarageSide,
  type Light3dStates
} from '../services/houseAnchors3d';
import type { CameraPresetId } from '../services/houseModel3d';
import type { Light } from '../types/models';
import HaConnectionModal from './HaConnectionModal.vue';
import { formatClock, nowPlayingService, type NowPlaying } from '../services/nowPlayingService';
import { SESSION_MODE, fetchSessionEntities } from '../services/haSessionApi';
import { homeAssistantService } from '../services/homeAssistantService';

// Loaded on demand so three.js is fetched only for the 3D view.
const HousePreview3D = defineAsyncComponent(() => import('./HousePreview3D.vue'));

const props = withDefaults(
  defineProps<{
    /** When true, fill the parent panel body instead of the whole browser viewport. */
    embedded?: boolean;
  }>(),
  { embedded: false }
);

type Mode = 'live' | 'demo';

const MODE_KEY = 'audioanalyzer_house3d_kiosk_mode';
const POLL_MS = 1000;

const presets: Array<{ id: CameraPresetId; short: string }> = [
  { id: 'street', short: 'Street' },
  { id: 'garage', short: 'Garage' },
  { id: 'entry', short: 'Entry' },
  { id: 'backyard', short: 'Backyard' },
  { id: 'topdown', short: 'Top' }
];

const lightsStore = useLightsStore();
const house = ref<{
  setCameraPreset(id: CameraPresetId): void;
  toggleGarageSide(): void;
  toggleMoveMode(): void;
  garageSide: GarageSide;
  moveMode: boolean;
} | null>(null);
const states = shallowRef<Light3dStates>({});
const showHaModal = ref(false);
const collapsed = ref(false);
const haConfigured = ref(false);
/** Live HA entities mapped onto the house when the designer has no saved lights yet. */
const discoveredLights = shallowRef<Light[]>([]);

const readConfigured = isHaConfigured;

const initialMode = (): Mode => {
  const fromUrl = new URLSearchParams(window.location.search).get('mode');
  if (fromUrl === 'live' || fromUrl === 'demo') return fromUrl;
  try {
    const stored = localStorage.getItem(MODE_KEY);
    if (stored === 'live' || stored === 'demo') return stored;
  } catch {
    // ignore unreadable storage
  }
  return readConfigured() ? 'live' : 'demo';
};

const mode = ref<Mode>(initialMode());
const effectiveMode = computed<Mode>(() => (mode.value === 'live' && haConfigured.value ? 'live' : 'demo'));

const usingDiscoveredLights = computed(
  () => lightsStore.lights.length === 0 && discoveredLights.value.length > 0
);

// Prefer designer-saved lights; else live HA discovery; else an empty list (demo still animates anchors).
const kioskLights = computed(() => {
  if (lightsStore.lights.length > 0) return lightsStore.lights;
  if (discoveredLights.value.length > 0) return discoveredLights.value;
  return buildDefaultHouseLights();
});

// Live Home Assistant polling (1 s, never overlapping) lives in the shared composable.
const { failures, lastError, lastOk, states: liveStates, restart } = useHaLiveLightStates(
  computed(() => effectiveMode.value === 'live'),
  () => kioskLights.value
);
// Until Home Assistant answers, live mode shows every light off rather than a frozen demo frame.
const liveOrDark = (): Light3dStates => liveStates.value ?? haStatesToLight3dStates(kioskLights.value, []);
watch(liveStates, () => {
  if (effectiveMode.value === 'live') states.value = liveOrDark();
});

const status = computed(() => {
  if (effectiveMode.value === 'demo') {
    return { kind: 'info', short: 'Demo', message: 'Animated demo show' };
  }
  if (failures.value >= 2) {
    return { kind: 'error', short: 'HA offline', message: `Home Assistant unreachable: ${lastError.value}` };
  }
  if (lastOk.value === null) {
    return { kind: 'info', short: 'Connecting…', message: 'Connecting to Home Assistant' };
  }
  return { kind: 'success', short: 'Live', message: 'Live state from Home Assistant' };
});

const setMode = (next: Mode) => {
  mode.value = next;
  try {
    localStorage.setItem(MODE_KEY, next);
  } catch {
    // preference simply is not remembered
  }
  if (next === 'live') {
    haConfigured.value = readConfigured();
    if (!haConfigured.value && !SESSION_MODE) showHaModal.value = true;
  }
};

const onHaSaved = () => {
  haConfigured.value = readConfigured();
  restart();
  showHaModal.value = false;
};

// --- demo loop (about 30 fps) ---
let demoTimer: ReturnType<typeof setInterval> | null = null;
const startDemo = () => {
  stopDemo();
  const tick = () => {
    states.value = buildDemoLightStates(performance.now() / 1000, kioskLights.value);
  };
  tick();
  demoTimer = setInterval(tick, 33);
};
const stopDemo = () => {
  if (demoTimer) clearInterval(demoTimer);
  demoTimer = null;
};

// --- now playing (HACS session: /api/hacls/nowplaying; standalone: Docker player URL) ---
const nowPlaying = ref<NowPlaying | null>(null);
const nowPlayingFailures = ref(0);
let nowPlayingBusy = false;

const showNowPlaying = computed(
  () =>
    effectiveMode.value === 'live' &&
    nowPlayingService.isAvailable() &&
    nowPlayingFailures.value < 3 &&
    nowPlaying.value !== null &&
    !house.value?.moveMode
);
const progressPercent = computed(() => {
  const np = nowPlaying.value;
  if (!np || np.duration <= 0) return 0;
  return Math.min(100, Math.max(0, (np.position / np.duration) * 100));
});

const pollNowPlaying = async () => {
  if (nowPlayingBusy || document.hidden || !nowPlayingService.isAvailable()) return;
  nowPlayingBusy = true;
  try {
    nowPlaying.value = await nowPlayingService.getNowPlaying();
    nowPlayingFailures.value = 0;
  } catch {
    nowPlayingFailures.value += 1;
  } finally {
    nowPlayingBusy = false;
  }
};

let nowPlayingTimer: ReturnType<typeof setInterval> | null = null;
const startPolling = () => {
  stopPolling();
  void pollNowPlaying();
  nowPlayingTimer = setInterval(() => void pollNowPlaying(), POLL_MS);
};
const stopPolling = () => {
  if (nowPlayingTimer) clearInterval(nowPlayingTimer);
  nowPlayingTimer = null;
};

const applyMode = () => {
  if (effectiveMode.value === 'live') {
    stopDemo();
    states.value = liveOrDark();
    startPolling();
  } else {
    stopPolling();
    startDemo();
  }
};

watch(effectiveMode, applyMode);

const discoverSessionLights = async () => {
  if (!SESSION_MODE || lightsStore.lights.length > 0) return;
  try {
    const entities = await fetchSessionEntities();
    if (entities.length > 0) discoveredLights.value = lightsFromHaEntities(entities);
  } catch {
    // Fall back to buildDefaultHouseLights via kioskLights.
  }
};

let previousOverflow = '';
let previousBackground = '';
onMounted(() => {
  if (!props.embedded) {
    previousOverflow = document.documentElement.style.overflow;
    previousBackground = document.documentElement.style.background;
    document.documentElement.style.overflow = 'hidden';
    document.documentElement.style.background = '#070b18';
  }
  lightsStore.applyDefault3dPlacements();
  if (SESSION_MODE) {
    homeAssistantService.initializeSession();
    haConfigured.value = true;
    void discoverSessionLights().then(() => {
      haConfigured.value = readConfigured();
      applyMode();
      restart();
    });
  } else {
    haConfigured.value = readConfigured();
  }
  applyMode();
});

onBeforeUnmount(() => {
  stopDemo();
  stopPolling();
  if (!props.embedded) {
    document.documentElement.style.overflow = previousOverflow;
    document.documentElement.style.background = previousBackground;
  }
});
</script>

<style scoped>
.kiosk {
  position: fixed;
  inset: 0;
  background: #070b18;
  z-index: 10;
}

.kiosk.embedded {
  position: absolute;
  z-index: 1;
}

.kiosk-scene {
  position: absolute;
  inset: 0;
}

.kiosk-bar {
  position: absolute;
  top: 10px;
  left: 10px;
  right: 10px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
  padding: 6px 8px;
  background: rgba(10, 14, 28, 0.72);
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 10px;
  backdrop-filter: blur(6px);
  width: fit-content;
  max-width: calc(100% - 20px);
  z-index: 5;
}

.kiosk-bar.collapsed {
  right: auto;
}

.bar-group {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.bar-button,
.bar-toggle {
  background: rgba(255, 255, 255, 0.08);
  color: #e8e8e8;
  padding: 5px 10px;
  font-size: 12px;
  border-radius: 6px;
  box-shadow: none;
}

.bar-button:hover,
.bar-toggle:hover {
  background: rgba(255, 255, 255, 0.18);
  transform: none;
  box-shadow: none;
}

.bar-button.active {
  background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
  color: #fff;
}

.status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: #c8d0e0;
  margin-left: auto;
}

.dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #667eea;
}

.status.success .dot {
  background: #2ecc71;
  box-shadow: 0 0 6px #2ecc71;
}

.status.error .dot {
  background: #e74c3c;
}

.kiosk-banner {
  position: absolute;
  left: 10px;
  right: 10px;
  bottom: 10px;
  padding: 8px 12px;
  background: rgba(10, 14, 28, 0.85);
  border: 1px solid rgba(102, 126, 234, 0.4);
  border-radius: 8px;
  color: #c8d0e0;
  font-size: 12px;
  z-index: 5;
}

.kiosk-banner.with-np {
  bottom: 74px;
}

.now-playing {
  position: absolute;
  left: 10px;
  bottom: 10px;
  width: min(420px, calc(100% - 20px));
  padding: 8px 12px;
  background: rgba(10, 14, 28, 0.78);
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 10px;
  backdrop-filter: blur(6px);
  color: #e8e8e8;
  z-index: 5;
}

.np-title {
  font-size: 14px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.np-progress {
  height: 6px;
  margin: 6px 0 4px;
  background: rgba(255, 255, 255, 0.14);
  border-radius: 3px;
  overflow: hidden;
}

.np-fill {
  height: 100%;
  background: linear-gradient(90deg, #2ecc71, #667eea);
  transition: width 1s linear;
}

.np-time,
.np-idle {
  font-size: 12px;
  color: #c8d0e0;
  font-variant-numeric: tabular-nums;
}

.kiosk-banner.error-banner {
  border-color: rgba(231, 76, 60, 0.6);
  color: #ffb4ac;
}
</style>
