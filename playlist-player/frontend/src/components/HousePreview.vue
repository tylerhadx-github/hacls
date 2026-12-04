<template>
  <div class="house-preview">
    <div ref="viewport" class="house-viewport">
      <div v-if="hasWebglError" class="house-overlay is-error" role="alert">
        <strong>3D preview unavailable</strong>
        <span>Your browser could not start WebGL. The show and audio still work.</span>
      </div>
      <div v-else-if="loading" class="house-overlay" role="status">Loading 3D house…</div>
    </div>
    <p v-if="!hasWebglError" class="house-hint">Drag sideways to orbit · pinch to zoom</p>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { Light } from '../types/models';
import { HouseScene3D, loadGarageSide, type Light3dStates } from '../services/houseModel3d';

const props = defineProps<{
  lights: Light[];
  lightStates: Light3dStates;
}>();

const emit = defineEmits<{
  (e: 'visible-change', visible: boolean): void;
}>();

const viewport = ref<HTMLElement | null>(null);
const loading = ref(true);
const hasWebglError = ref(false);

let scene: HouseScene3D | null = null;
let intersection: IntersectionObserver | null = null;
let inView = true;

const syncActive = () => {
  scene?.setActive(inView && !document.hidden);
};

onMounted(() => {
  const host = viewport.value;
  if (!host) return;
  try {
    scene = new HouseScene3D(host, { garageSide: loadGarageSide(), pickEnabled: false });
    // OrbitControls sets touch-action:none, which traps page scroll on phones.
    // pan-y lets a vertical swipe scroll the page; horizontal drag and pinch still reach the controls.
    scene.renderer.domElement.style.touchAction = 'pan-y';
  } catch {
    scene?.dispose();
    scene = null;
    // A failure mid-construction can leave a canvas behind: remove it so only the message shows
    host.querySelectorAll('canvas').forEach(canvas => canvas.remove());
    hasWebglError.value = true;
    loading.value = false;
    return;
  }

  scene.setLights(props.lights);
  scene.setStates(props.lightStates);
  loading.value = false;

  if (typeof IntersectionObserver !== 'undefined') {
    intersection = new IntersectionObserver(entries => {
      const visible = entries.some(e => e.isIntersecting);
      if (visible !== inView) emit('visible-change', visible);
      inView = visible;
      syncActive();
    });
    intersection.observe(host);
  }
  document.addEventListener('visibilitychange', syncActive);
  syncActive();
});

onBeforeUnmount(() => {
  intersection?.disconnect();
  intersection = null;
  document.removeEventListener('visibilitychange', syncActive);
  scene?.dispose();
  scene = null;
});

watch(() => props.lights, lights => scene?.setLights(lights), { deep: true });
watch(() => props.lightStates, states => scene?.setStates(states));
</script>

<style scoped>
.house-preview {
  width: 100%;
}

.house-viewport {
  position: relative;
  width: 100%;
  height: var(--house-h, 320px);
  min-height: 200px;
  border-radius: 12px;
  overflow: hidden;
  background: #070b18;
  border: 1px solid rgba(255, 255, 255, 0.08);
}

.house-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 24px;
  text-align: center;
  color: #c8d0e0;
  background: rgba(7, 11, 24, 0.85);
  z-index: 3;
  font-size: 14px;
}

.house-overlay.is-error strong {
  color: #ff9d9d;
}

.house-hint {
  margin-top: 8px;
  text-align: center;
  font-size: 0.8em;
  color: #9ca3af;
}
</style>
