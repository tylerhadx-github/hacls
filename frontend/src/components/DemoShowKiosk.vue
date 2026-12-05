<template>
  <div class="demo-kiosk">
    <HousePreview3D
      ref="house"
      class="demo-scene"
      :lights="lights"
      :light-states="states"
      toolbar="none"
      height="100%"
      :persist-garage-side="false"
      hud-placement="bottom"
    />

    <div class="demo-bar">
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
      </div>
      <span class="status" :class="statusKind" :title="statusMessage">
        <span class="dot"></span>{{ statusShort }}
      </span>
    </div>

    <div class="now-playing" role="status">
      <div class="np-title">♪ {{ songTitle }}</div>
      <div class="np-progress" :aria-label="`${songTitle} progress`">
        <div class="np-fill" :style="{ width: progressPercent + '%' }"></div>
      </div>
      <div class="np-time">
        {{ formatClock(playhead) }}
        <template v-if="duration > 0"> / {{ formatClock(duration) }}</template>
      </div>
    </div>

    <div v-if="!started" class="play-overlay">
      <div class="play-card">
        <h1>HACLS</h1>
        <p>A music-synced preview of the 3D house. Synthetic demo audio — no Home Assistant required.</p>
        <button class="play-cta" :disabled="loading" @click="start">
          {{ loading ? 'Loading…' : '▶ Play demo' }}
        </button>
        <p v-if="loadError" class="play-error">{{ loadError }}</p>
      </div>
    </div>

    <audio ref="audioEl" :src="audioSrc" loop preload="auto" @timeupdate="onTime" @ended="onTime" />
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import { buildDemoLightStates } from '../services/houseLightStates';
import type { Light3dStates } from '../services/houseAnchors3d';
import type { CameraPresetId } from '../services/houseModel3d';
import { LightType, type Light } from '../types/models';
import { formatClock } from '../services/nowPlayingService';

const HousePreview3D = defineAsyncComponent(() => import('./HousePreview3D.vue'));

interface DemoFixture {
  title?: string;
  songTitle?: string;
  audioUrl?: string;
  lights: Array<Record<string, unknown>>;
}

const presets: Array<{ id: CameraPresetId; short: string }> = [
  { id: 'street', short: 'Street' },
  { id: 'garage', short: 'Garage' },
  { id: 'entry', short: 'Entry' },
  { id: 'backyard', short: 'Backyard' },
  { id: 'topdown', short: 'Top' }
];

const house = ref<{
  setCameraPreset(id: CameraPresetId): void;
  toggleGarageSide(): void;
} | null>(null);
const audioEl = ref<HTMLAudioElement | null>(null);
const lights = shallowRef<Light[]>([]);
const states = shallowRef<Light3dStates>({});
const started = ref(false);
const loading = ref(true);
const loadError = ref('');
const songTitle = ref('Demo Show');
const audioSrc = ref('');
const playhead = ref(0);
const duration = ref(0);

const progressPercent = computed(() => {
  if (duration.value <= 0) return 0;
  return Math.min(100, Math.max(0, (playhead.value / duration.value) * 100));
});

const statusKind = computed(() => (started.value ? 'success' : 'info'));
const statusShort = computed(() => (started.value ? 'Playing' : 'Ready'));
const statusMessage = computed(() =>
  started.value ? 'Demo show synced to the audio clock' : 'Press Play demo to start'
);

const asLightType = (value: unknown): LightType => {
  const raw = typeof value === 'string' ? value : '';
  if ((Object.values(LightType) as string[]).includes(raw)) return raw as LightType;
  return LightType.LifxBulb;
};

const hydrateLights = (rows: Array<Record<string, unknown>>): Light[] =>
  rows.map((row, index) => {
    const entityId = typeof row.entityId === 'string' ? row.entityId : `light.demo_${index}`;
    const id = typeof row.id === 'string' ? row.id : entityId.replace(/\./g, '_');
    const light: Light = {
      id,
      name: typeof row.name === 'string' ? row.name : id,
      entityId,
      type: asLightType(row.type),
      position:
        row.position && typeof row.position === 'object'
          ? (row.position as { x: number; y: number })
          : { x: 0, y: 0 },
      hasSegments: row.hasSegments === true,
      segmentCount: typeof row.segmentCount === 'number' ? row.segmentCount : undefined,
      anchorId: typeof row.anchorId === 'string' ? row.anchorId : undefined,
      fixtureMeshType: typeof row.fixtureMeshType === 'string' ? (row.fixtureMeshType as Light['fixtureMeshType']) : undefined,
      alsoAnchorIds: Array.isArray(row.alsoAnchorIds)
        ? row.alsoAnchorIds.filter((v): v is string => typeof v === 'string')
        : undefined
    };
    return light;
  });

const applyPlayhead = (t: number) => {
  playhead.value = t;
  states.value = buildDemoLightStates(t, lights.value);
};

const onTime = () => {
  const el = audioEl.value;
  if (!el) return;
  if (Number.isFinite(el.duration) && el.duration > 0) duration.value = el.duration;
  applyPlayhead(el.currentTime);
};

const start = async () => {
  const el = audioEl.value;
  if (!el || loading.value) return;
  try {
    el.currentTime = 0;
    await el.play();
    started.value = true;
    applyPlayhead(0);
  } catch (error) {
    loadError.value = error instanceof Error ? error.message : 'Could not start audio playback.';
  }
};

let previousOverflow = '';
let previousBackground = '';
let raf = 0;

const tick = () => {
  if (started.value) onTime();
  raf = requestAnimationFrame(tick);
};

onMounted(async () => {
  previousOverflow = document.documentElement.style.overflow;
  previousBackground = document.documentElement.style.background;
  document.documentElement.style.overflow = 'hidden';
  document.documentElement.style.background = '#070b18';

  try {
    const res = await fetch(`${import.meta.env.BASE_URL}demo/house-lights.json`);
    if (!res.ok) throw new Error(`Could not load demo fixture (${res.status}).`);
    const data = (await res.json()) as DemoFixture;
    lights.value = hydrateLights(Array.isArray(data.lights) ? data.lights : []);
    songTitle.value = data.songTitle || data.title || 'Demo Show';
    const audioPath = data.audioUrl || 'demo/demo-clip.wav';
    audioSrc.value = audioPath.startsWith('http')
      ? audioPath
      : `${import.meta.env.BASE_URL}${audioPath.replace(/^\//, '')}`;
    applyPlayhead(0);
  } catch (error) {
    loadError.value = error instanceof Error ? error.message : 'Failed to load the demo.';
  } finally {
    loading.value = false;
  }

  raf = requestAnimationFrame(tick);
});

onBeforeUnmount(() => {
  cancelAnimationFrame(raf);
  audioEl.value?.pause();
  document.documentElement.style.overflow = previousOverflow;
  document.documentElement.style.background = previousBackground;
});
</script>

<style scoped>
.demo-kiosk {
  position: fixed;
  inset: 0;
  background: #070b18;
  z-index: 10;
}

.demo-scene {
  position: absolute;
  inset: 0;
}

.demo-bar {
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

.bar-group {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.bar-button {
  background: rgba(255, 255, 255, 0.08);
  color: #e8e8e8;
  padding: 5px 10px;
  font-size: 12px;
  border-radius: 6px;
  box-shadow: none;
  border: none;
  cursor: pointer;
}

.bar-button:hover {
  background: rgba(255, 255, 255, 0.18);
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
  transition: width 0.1s linear;
}

.np-time {
  font-size: 12px;
  color: #c8d0e0;
  font-variant-numeric: tabular-nums;
}

.play-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(4, 8, 18, 0.72);
  z-index: 20;
  padding: 24px;
}

.play-card {
  max-width: 420px;
  text-align: center;
  color: #e8e8e8;
  padding: 28px 24px;
  border-radius: 16px;
  background: rgba(12, 16, 32, 0.92);
  border: 1px solid rgba(255, 255, 255, 0.12);
}

.play-card h1 {
  margin: 0 0 8px;
  font-size: 32px;
  background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
  -webkit-background-clip: text;
  -webkit-text-fill-color: transparent;
  background-clip: text;
}

.play-card p {
  margin: 0 0 18px;
  color: #c8d0e0;
  font-size: 14px;
  line-height: 1.45;
}

.play-cta {
  background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
  color: #fff;
  border: none;
  border-radius: 10px;
  padding: 12px 22px;
  font-size: 16px;
  font-weight: 600;
  cursor: pointer;
}

.play-cta:disabled {
  opacity: 0.6;
  cursor: wait;
}

.play-error {
  margin-top: 12px !important;
  color: #ffb4ac !important;
}
</style>
