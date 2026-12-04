<template>
  <div class="waveform-viewer">
    <div v-show="audioStore.audioUrl" ref="waveformContainer" class="waveform-container"></div>
    <div v-if="!audioStore.audioUrl" class="waveform-container energy-only" :title="energyTitle">
      <svg v-if="energyPath" :viewBox="`0 0 ${ENERGY_WIDTH} ${ENERGY_HEIGHT}`" preserveAspectRatio="none" class="energy-svg">
        <path :d="energyPath" class="energy-fill" />
      </svg>
      <span v-else class="energy-empty">No analysis loaded</span>
    </div>
    <div v-if="audioStore.audioUrl" class="waveform-controls">
      <button @click="togglePlayPause" class="control-button">
        {{ isPlaying ? '⏸️ Pause' : '▶️ Play' }}
      </button>
      <div class="time-display">
        {{ formatTime(currentTime) }} / {{ formatTime(duration) }}
      </div>
    </div>
    <div v-else class="waveform-controls">
      <div class="time-display">Duration {{ formatTime(audioStore.duration) }} · no audio attached</div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, shallowRef, onMounted, onUnmounted, watch } from 'vue';
import WaveSurfer from 'wavesurfer.js';
import { useAudioStore } from '../stores/audioStore';

const ENERGY_WIDTH = 1000;
const ENERGY_HEIGHT = 100;

const audioStore = useAudioStore();
const waveformContainer = ref<HTMLElement | null>(null);
const wavesurfer = shallowRef<WaveSurfer | null>(null);
const isPlaying = ref(false);
const currentTime = ref(0);
const duration = ref(0);

const formatTime = (seconds: number): string => {
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${secs.toString().padStart(2, '0')}`;
};

const energyTitle = computed(() =>
  audioStore.analysisSource === 'synthetic'
    ? 'Placeholder beat grid (no audio analysis for this show)'
    : 'Volume from the cached analysis'
);

/** Mirrored volume outline of the analysis timeline, downsampled to the SVG width. */
const energyPath = computed(() => {
  const timeline = audioStore.timeline;
  const total = audioStore.duration;
  if (timeline.length === 0 || total <= 0) return '';
  const buckets = 200;
  const levels = new Array<number>(buckets).fill(0);
  for (const point of timeline) {
    const bucket = Math.min(buckets - 1, Math.floor((point.time / total) * buckets));
    levels[bucket] = Math.max(levels[bucket], Math.max(0, Math.min(100, point.volume)) / 100);
  }
  const mid = ENERGY_HEIGHT / 2;
  const step = ENERGY_WIDTH / (buckets - 1);
  const top = levels.map((level, i) => `${(i * step).toFixed(1)},${(mid - level * mid * 0.95).toFixed(1)}`);
  const bottom = levels
    .map((level, i) => `${(i * step).toFixed(1)},${(mid + level * mid * 0.95).toFixed(1)}`)
    .reverse();
  return `M${top.join(' L')} L${bottom.join(' L')} Z`;
});

const togglePlayPause = () => {
  if (wavesurfer.value) {
    wavesurfer.value.playPause();
  }
};

const destroyWavesurfer = () => {
  wavesurfer.value?.destroy();
  wavesurfer.value = null;
  isPlaying.value = false;
  currentTime.value = 0;
  duration.value = 0;
};

const createWavesurfer = (url: string) => {
  if (!waveformContainer.value) return;
  destroyWavesurfer();
  const instance = WaveSurfer.create({
    container: waveformContainer.value,
    waveColor: 'rgba(102, 126, 234, 0.3)',
    progressColor: '#667eea',
    cursorColor: '#764ba2',
    height: 100,
    barWidth: 2,
    barGap: 1,
    barRadius: 2,
  });
  wavesurfer.value = instance;

  instance.load(url);
  instance.on('play', () => {
    isPlaying.value = true;
  });
  instance.on('pause', () => {
    isPlaying.value = false;
  });
  instance.on('audioprocess', (time) => {
    currentTime.value = time;
  });
  instance.on('ready', () => {
    duration.value = instance.getDuration();
  });
  instance.on('finish', () => {
    isPlaying.value = false;
  });
};

onMounted(() => {
  if (audioStore.audioUrl) createWavesurfer(audioStore.audioUrl);
});

watch(
  () => audioStore.audioUrl,
  url => {
    if (url) createWavesurfer(url);
    else destroyWavesurfer();
  }
);

onUnmounted(destroyWavesurfer);
</script>

<style scoped>
.waveform-viewer {
  margin: 20px 0;
}

.waveform-container {
  background: rgba(0, 0, 0, 0.2);
  border-radius: 8px;
  padding: 10px;
  margin-bottom: 16px;
}

.energy-only {
  height: 100px;
  display: flex;
  align-items: center;
  justify-content: center;
}

.energy-svg {
  width: 100%;
  height: 100%;
}

.energy-fill {
  fill: rgba(102, 126, 234, 0.35);
  stroke: rgba(102, 126, 234, 0.8);
  stroke-width: 1;
  vector-effect: non-scaling-stroke;
}

.energy-empty {
  color: #a0a0a0;
  font-size: 13px;
}

.waveform-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 16px;
}

.control-button {
  padding: 12px 24px;
}

.time-display {
  color: #a0a0a0;
  font-family: 'Courier New', monospace;
  font-size: 14px;
}
</style>
