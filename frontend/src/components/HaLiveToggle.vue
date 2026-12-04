<template>
  <div class="ha-live">
    <label class="live-switch" title="Mirror the real Home Assistant light state (read-only)">
      <input v-model="enabled" type="checkbox" role="switch" :aria-checked="enabled" />
      <span>Live</span>
    </label>
    <template v-if="enabled">
      <span class="live-status" :class="status.kind" :title="status.message" role="status">
        <span class="dot"></span>{{ status.short }}
      </span>
      <span v-if="status.kind === 'error'" class="live-detail">{{ status.message }}</span>
      <span v-else-if="status.kind === 'warn'" class="live-detail">
        Add the Home Assistant URL and token in the ⚙️ HA Connection settings.
      </span>
    </template>
    <button class="secondary live-config" @click="showHaModal = true">⚙️ HA Connection</button>
    <HaConnectionModal v-if="showHaModal" @close="showHaModal = false" @saved="onHaSaved" />
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, toRef, watch } from 'vue';
import { useDesignerLiveLightStates } from '../composables/useHaLiveLightStates';
import type { Light3dStates } from '../services/houseAnchors3d';
import type { Light } from '../types/models';
import HaConnectionModal from './HaConnectionModal.vue';

const props = withDefaults(
  defineProps<{
    lights: Light[];
    /** False while the owning designer step is hidden, so it does not keep the shared poll alive. */
    active?: boolean;
  }>(),
  { active: true }
);
const emit = defineEmits<{
  /** Live states while the toggle is on and a poll has succeeded; otherwise null (show designed states). */
  (e: 'update:states', value: Light3dStates | null): void;
}>();

const showHaModal = ref(false);

const { enabled, configured, failures, lastError, lastOk, states, restart } = useDesignerLiveLightStates(
  toRef(props, 'active'),
  () => props.lights
);

const status = computed(() => {
  if (!configured.value) return { kind: 'warn', short: 'Not configured', message: 'Home Assistant is not configured' };
  if (failures.value >= 2) {
    return { kind: 'error', short: 'Error', message: `Home Assistant unreachable: ${lastError.value}` };
  }
  if (lastOk.value === null) return { kind: 'info', short: 'Connecting…', message: 'Connecting to Home Assistant' };
  return { kind: 'success', short: 'Live', message: 'Live state from Home Assistant' };
});

// Live states replace the designed ones only while the toggle is on and data has arrived.
watch(
  [enabled, states],
  () => emit('update:states', enabled.value ? states.value : null),
  { immediate: true }
);

const onHaSaved = () => {
  showHaModal.value = false;
  restart();
};

onBeforeUnmount(() => emit('update:states', null));
</script>

<style scoped>
.ha-live {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  margin: 8px 0;
  font-size: 13px;
}

.live-switch {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
  font-weight: 600;
}

.live-switch input {
  width: auto;
  margin: 0;
}

.live-status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: #c8d0e0;
}

.dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #667eea;
}

.live-status.success .dot {
  background: #2ecc71;
  box-shadow: 0 0 6px #2ecc71;
}

.live-status.error .dot {
  background: #e74c3c;
}

.live-status.warn .dot {
  background: #f1c40f;
}

.live-detail {
  color: #ffb4ac;
  font-size: 12px;
}

.live-status.warn + .live-detail {
  color: #c8d0e0;
}

.live-config {
  padding: 4px 10px;
  font-size: 12px;
}
</style>
