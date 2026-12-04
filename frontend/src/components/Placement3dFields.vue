<template>
  <div class="placement-3d">
    <div class="form-group">
      <label>House Location Preset</label>
      <select
        :value="model.anchorId"
        @focus="refreshAssets"
        @pointerdown="refreshAssets"
        @change="onAnchorChange(($event.target as HTMLSelectElement).value)"
      >
        <option value="">Auto (best guess from name)</option>
        <option v-for="anchor in HOUSE_3D_ANCHOR_LIST" :key="anchor.id" :value="anchor.id">{{ anchor.label }}</option>
        <optgroup v-if="userAssets.length > 0" label="➕ Your added assets">
          <option v-for="asset in userAssets" :key="asset.id" :value="asset.id">{{ asset.label }}</option>
        </optgroup>
        <option :value="CUSTOM_ANCHOR_ID">Custom XYZ</option>
        <option :value="HIDDEN_ANCHOR_ID">Not on the house (don't show in 3D)</option>
      </select>
    </div>
    <div class="form-group">
      <label>3D Fixture Type</label>
      <select
        :value="model.fixtureMeshType"
        :disabled="isPreset"
        @change="update({ fixtureMeshType: ($event.target as HTMLSelectElement).value as FixtureMeshType | '' })"
      >
        <option value="">Auto</option>
        <option v-for="type in FIXTURE_MESH_TYPES" :key="type.value" :value="type.value">{{ type.label }}</option>
      </select>
      <small v-if="isPreset">Fixture type follows the selected preset.</small>
    </div>
    <div v-if="showCoords" class="xyz-row">
      <div class="form-group">
        <label>X (m)</label>
        <input type="number" step="0.1" :value="model.x ?? ''" @input="onCoord('x', $event)" />
      </div>
      <div class="form-group">
        <label>Y (m)</label>
        <input type="number" step="0.1" :value="model.y ?? ''" @input="onCoord('y', $event)" />
      </div>
      <div class="form-group">
        <label>Z (m)</label>
        <input type="number" step="0.1" :value="model.z ?? ''" @input="onCoord('z', $event)" />
      </div>
    </div>
    <small v-if="showCoords" class="coords-help">
      X = left/right, Y = height, Z = toward the street. Changing a preset's coordinates nudges the fixture from its default spot.
    </small>
    <details v-if="!isHidden" class="also-group" :open="model.alsoAnchorIds.length > 0" @toggle="refreshAssets">
      <summary>
        Same switch also lights up…
        <span v-if="model.alsoAnchorIds.length > 0">({{ model.alsoAnchorIds.length }})</span>
      </summary>
      <small class="coords-help">
        Tick other items in the 3D house that turn on and off with this light (for example two trees on one plug).
      </small>
      <label v-for="item in alsoChoices" :key="item.id" class="also-row">
        <input type="checkbox" :checked="model.alsoAnchorIds.includes(item.id)" @change="toggleAlso(item.id)" />
        {{ item.label }}
      </label>
    </details>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, shallowRef } from 'vue';
import type { FixtureMeshType } from '../types/models';
import {
  CUSTOM_ANCHOR_ID,
  FIXTURE_MESH_TYPES,
  HIDDEN_ANCHOR_ID,
  HOUSE_3D_ANCHOR_LIST,
  USER_ASSETS_KEY,
  getEffectiveAnchor,
  isKnownAnchorId,
  loadUserAssets,
  reloadUserAssets,
  subscribeUserAssets,
  type House3dAnchor,
  type Placement3dForm
} from '../services/houseAnchors3d';

const props = defineProps<{ modelValue: Placement3dForm }>();
const emit = defineEmits<{ (e: 'update:modelValue', value: Placement3dForm): void }>();

// Assets added in the 3D view live outside Vue reactivity, so re-read them when the menu opens.
const userAssets = shallowRef<House3dAnchor[]>([...loadUserAssets()]);
const refreshAssets = () => (userAssets.value = [...loadUserAssets()]);
const onStorage = (event: StorageEvent) => {
  if (event.key !== USER_ASSETS_KEY && event.key !== null) return;
  reloadUserAssets();
  refreshAssets();
};
let unsubscribe: (() => void) | null = null;
onMounted(() => {
  window.addEventListener('storage', onStorage);
  unsubscribe = subscribeUserAssets(refreshAssets);
});
onBeforeUnmount(() => {
  window.removeEventListener('storage', onStorage);
  unsubscribe?.();
});

const model = computed(() => props.modelValue);
const isPreset = computed(() => isKnownAnchorId(props.modelValue.anchorId));
const isHidden = computed(() => props.modelValue.anchorId === HIDDEN_ANCHOR_ID);
const showCoords = computed(() => !!props.modelValue.anchorId && !isHidden.value);

const update = (patch: Partial<Placement3dForm>) => emit('update:modelValue', { ...props.modelValue, ...patch });

// Every house item except this light's own main one.
const alsoChoices = computed(() =>
  [...HOUSE_3D_ANCHOR_LIST, ...userAssets.value].filter(item => item.id !== props.modelValue.anchorId)
);
const toggleAlso = (id: string) => {
  const current = props.modelValue.alsoAnchorIds ?? [];
  update({ alsoAnchorIds: current.includes(id) ? current.filter(x => x !== id) : [...current, id] });
};

const onAnchorChange = (anchorId: string) => {
  const preset = getEffectiveAnchor(anchorId);
  if (preset) {
    update({
      anchorId,
      fixtureMeshType: preset.fixtureMeshType,
      x: preset.position.x,
      y: preset.position.y,
      z: preset.position.z
    });
  } else if (anchorId === HIDDEN_ANCHOR_ID) {
    update({ anchorId, fixtureMeshType: '', x: null, y: null, z: null, alsoAnchorIds: [] });
  } else if (anchorId === CUSTOM_ANCHOR_ID) {
    update({
      anchorId,
      fixtureMeshType: props.modelValue.fixtureMeshType || 'sconce',
      x: props.modelValue.x ?? 0,
      y: props.modelValue.y ?? 1.5,
      z: props.modelValue.z ?? 4
    });
  } else {
    update({ anchorId: '', x: null, y: null, z: null });
  }
};

const onCoord = (axis: 'x' | 'y' | 'z', event: Event) => {
  const raw = (event.target as HTMLInputElement).value;
  const value = raw === '' ? null : Number(raw);
  update({ [axis]: value !== null && Number.isFinite(value) ? value : null } as Partial<Placement3dForm>);
};
</script>

<style scoped>
.placement-3d select,
.placement-3d input {
  width: 100%;
}

.xyz-row {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 8px;
}

.also-group {
  margin-top: 8px;
}

.also-group summary {
  cursor: pointer;
  font-size: 13px;
}

.also-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  margin-top: 4px;
}

.also-row input {
  width: auto;
}

.coords-help {
  display: block;
  color: #a0a0a0;
  font-size: 11px;
  margin-top: 4px;
}

.form-group small {
  display: block;
  color: #a0a0a0;
  font-size: 11px;
  margin-top: 4px;
}
</style>
