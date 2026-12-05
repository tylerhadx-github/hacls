<template>
  <div class="house-preview-3d" :class="{ compact: toolbar === 'none' }">
    <div v-if="toolbar === 'full'" class="h3d-toolbar">
      <div class="h3d-group" role="group" aria-label="Camera presets">
        <button
          v-for="preset in CAMERA_PRESETS"
          :key="preset.id"
          class="secondary small"
          :disabled="!!webglError"
          @click="setCameraPreset(preset.id)"
        >
          {{ preset.label }}
        </button>
      </div>
      <div class="h3d-group">
        <button
          class="secondary small"
          :disabled="!!webglError || hasCustomModel"
          :title="hasCustomModel ? 'Layout flip applies to the built-in house only' : 'Mirror the house layout'"
          @click="toggleGarageSide"
        >
          ↔️ Flip Garage {{ garageSide === 'left' ? 'Right' : 'Left' }}
        </button>
        <label class="secondary small file-button" :class="{ disabled: !!webglError }">
          📦 Load Custom .glb/.gltf
          <input type="file" accept=".glb,.gltf" :disabled="!!webglError" @change="onModelFile" />
        </label>
        <button v-if="hasCustomModel" class="secondary small" @click="useSplitLevelHouse">
          🏠 Use Split-Level House
        </button>
        <button
          class="small move-toggle"
          :class="moveMode ? 'is-active' : 'secondary'"
          :disabled="!!webglError"
          :aria-pressed="moveMode"
          title="Drag fixtures, trees and strip points to match your house"
          @click="toggleMoveMode"
        >
          ✋ Move / Adjust
        </button>
      </div>
    </div>

    <div ref="viewport" class="h3d-viewport" :style="{ height }">
      <div v-if="webglError" class="h3d-overlay is-error">
        <strong>3D preview unavailable</strong>
        <span>{{ webglError }}</span>
        <span>Switch to the 2D layout view to keep working.</span>
      </div>
      <div v-else-if="loadingModel" class="h3d-overlay">Loading 3D model…</div>
      <div v-if="modelError" class="h3d-badge is-error">{{ modelError }}</div>
      <div v-if="notInShowNames.length > 0" class="h3d-not-in-show" data-testid="h3d-not-in-show">
        Not in show (drawn dark, never animated): {{ notInShowNames.join(', ') }}
      </div>
      <div v-if="hover" class="h3d-tooltip" :style="{ left: hover.x + 'px', top: hover.y + 'px' }">
        {{ hover.label }}
      </div>
      <div v-if="mode === 'edit' && !webglError && !moveMode" class="h3d-hint">
        Click a light to select it. With a light selected, click a fixture to move the light there.
      </div>
      <div
        v-if="moveMode && !webglError"
        class="h3d-edit-hud"
        :class="`at-${hudPlacement}`"
        :style="hudStyle"
        @pointerdown.stop
      >
        <template v-if="editSelection">
          <strong class="hud-label">
            ✋ {{ editSelection.label }}
            <span v-if="editSelection.userAdded" class="hud-tag">added</span>
          </strong>
          <span class="hud-device" :class="{ 'is-empty': attachedDevices.length === 0 }" data-testid="hud-device">
            💡 Attached {{ attachedDevices.length > 1 ? 'devices' : 'device' }}:
            <template v-if="attachedDevices.length > 0">
              <span v-for="device in attachedDevices" :key="device.light.id" class="hud-device-item">
                <strong>{{ device.light.name }}</strong> <code>{{ device.light.entityId }}</code><em v-if="device.shared"> (shared)</em>
              </span>
            </template>
            <template v-else>none yet. Choose one below.</template>
          </span>
          <span v-if="editSelection.fixtureMeshType === 'strip'" class="hud-note">
            {{
              editSelection.pointIndex === null
                ? 'Drag the arrows to move the whole strip, or click a blue point to bend it.'
                : `Point ${editSelection.pointIndex + 1} of ${editSelection.pointCount}`
            }}
          </span>
          <span v-else class="hud-note">Drag the arrows to move it.</span>
          <div class="hud-actions">
            <button
              class="small add-toggle"
              :class="addOpen ? 'is-active' : 'secondary'"
              :aria-expanded="addOpen"
              @click="addOpen = !addOpen"
            >
              ➕ Add Asset
            </button>
            <button class="secondary small" title="Copy this fixture 1.2 m to the right" @click="duplicateItem">⧉ Duplicate</button>
            <template v-if="editSelection.userAdded">
              <button class="secondary small" @click="renameItem">✏️ Rename</button>
              <button class="secondary small danger" @click="deleteItem">🗑 Delete</button>
            </template>
            <template v-if="editSelection.resizable">
              <button class="secondary small" title="Make it smaller" @click="scene?.adjustEditSize(-1)">Size −</button>
              <button class="secondary small" title="Make it bigger" @click="scene?.adjustEditSize(1)">Size +</button>
            </template>
            <template v-if="editSelection.fixtureMeshType === 'strip'">
              <button class="secondary small" :disabled="editSelection.pointCount >= 32" title="Add a bend point" @click="scene?.addEditBend()">+ Bend</button>
              <button
                class="secondary small"
                :disabled="editSelection.pointIndex === null || editSelection.pointCount <= 2"
                title="Remove the selected point"
                @click="scene?.removeEditBend()"
              >
                − Bend
              </button>
            </template>
            <button
              v-if="!editSelection.userAdded"
              class="secondary small"
              :disabled="!editSelection.overridden"
              @click="scene?.resetEditItem()"
            >
              ↺ Reset Item
            </button>
            <button class="secondary small" @click="resetAll">↺ Reset All</button>
            <button class="small" @click="toggleMoveMode">Done</button>
          </div>
        </template>
        <template v-else>
          <span class="hud-note">✋ Move mode: click a light, bush, tree or strip to adjust it, or add something new.</span>
          <div class="hud-actions">
            <button
              class="small add-toggle"
              :class="addOpen ? 'is-active' : 'secondary'"
              :aria-expanded="addOpen"
              @click="addOpen = !addOpen"
            >
              ➕ Add Asset
            </button>
            <button class="secondary small" @click="resetAll">↺ Reset All</button>
            <button class="small" @click="toggleMoveMode">Done</button>
          </div>
        </template>
        <div v-if="editSelection" class="assign-row">
          <label for="h3d-assign">💡 Home Assistant light</label>
          <select
            id="h3d-assign"
            :value="assignedLight?.entityId ?? ''"
            :disabled="assigning"
            @focus="loadHaOptions"
            @pointerdown="loadHaOptions"
            @change="assignEntity(($event.target as HTMLSelectElement).value)"
          >
            <option value="" disabled>
              {{ assignedLight || sharedWith ? 'Change light…' : 'Choose a light…' }}
            </option>
            <option v-if="assignedLight && !haOptionIds.has(assignedLight.entityId)" :value="assignedLight.entityId">
              {{ assignedLight.name }} — {{ assignedLight.entityId }}
            </option>
            <optgroup label="Lights">
              <option v-for="entity in lightOptions" :key="entity.entity_id" :value="entity.entity_id">
                {{ entity.friendly_name }} — {{ entity.entity_id }}
              </option>
            </optgroup>
            <optgroup label="Switches / plugs">
              <option v-for="entity in switchOptions" :key="entity.entity_id" :value="entity.entity_id">
                {{ entity.friendly_name }} — {{ entity.entity_id }}
              </option>
            </optgroup>
          </select>
          <span v-if="haLoading" class="hud-note">Loading Home Assistant lights…</span>
          <span v-if="assignMessage" class="hud-note" role="status">{{ assignMessage }}</span>
        </div>
        <div v-if="addOpen" class="asset-picker" role="group" aria-label="Add an asset">
          <button
            v-for="preset in HOUSE_3D_ASSET_PRESETS"
            :key="preset.kind"
            class="secondary small asset-option"
            :title="`Add a ${preset.label.toLowerCase()} and grab it with the arrows`"
            @click="addAsset(preset.kind)"
          >
            <span class="asset-icon" aria-hidden="true">{{ preset.icon }}</span>{{ preset.label }}
          </button>
        </div>
        <span v-if="hudMessage" class="hud-note is-warn" role="status">{{ hudMessage }}</span>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { Light } from '../types/models';
import { useLightsStore } from '../stores/lightsStore';
import { hoverLabelWithShowState, lightsNotInShow } from '../services/lightsInShow';
import { homeAssistantService, type EntityCapabilities } from '../services/homeAssistantService';
import {
  ANCHOR_OVERRIDES_KEY,
  CAMERA_PRESETS,
  HOUSE_3D_ASSET_PRESETS,
  HouseScene3D,
  MAX_USER_ASSETS,
  USER_ASSETS_KEY,
  cleanAlsoAnchorIds,
  loadGarageSide,
  resolveLightPlacements,
  saveGarageSide,
  subscribeUserAssets,
  type CameraPresetId,
  type GarageSide,
  type House3dAssetKind,
  type HouseAdjustment,
  type HouseEditSelection,
  type HousePick,
  type MeshProfileId,
  type Vec3
} from '../services/houseModel3d';
import { currentMeshProfile, housePackState } from '../services/housePackService';

type LightStateInput = Record<
  string,
  {
    color: { r: number; g: number; b: number };
    brightness: number;
    isOn: boolean;
    segmentColors?: { r: number; g: number; b: number }[];
  }
>;

const props = withDefaults(
  defineProps<{
    lights?: Light[];
    lightStates?: LightStateInput;
    selectedLightId?: string | null;
    mode?: 'view' | 'edit';
    toolbar?: 'full' | 'none';
    height?: string;
    /** When false, Flip only lasts for this session (kiosk / shared HA dashboards). */
    persistGarageSide?: boolean;
    /** Where the ✋ Move / Adjust panel sits inside the viewport. */
    hudPlacement?: 'top' | 'bottom';
  }>(),
  {
    lights: () => [],
    lightStates: () => ({}),
    selectedLightId: null,
    mode: 'view',
    toolbar: 'full',
    height: '520px',
    persistGarageSide: true,
    hudPlacement: 'top'
  }
);

const MAX_MODEL_BYTES = 50 * 1024 * 1024;

const emit = defineEmits<{
  (e: 'select-light', lightId: string): void;
  (e: 'pick-anchor', payload: { anchorId: string; fixtureId: string }): void;
  (e: 'adjust-light', payload: { lightId: string; anchorId: string; position3d?: Vec3; stripPoints3d?: Vec3[] }): void;
  /** A ➕ added asset was deleted; lights placed on it should return to auto placement. */
  (e: 'asset-removed', anchorId: string): void;
}>();

const viewport = ref<HTMLElement | null>(null);
const garageSide = ref<GarageSide>(loadGarageSide());
const hasCustomModel = ref(false);
const loadingModel = ref(false);
const modelError = ref('');
const webglError = ref('');
const hover = ref<{ label: string; x: number; y: number } | null>(null);
/** Designer views only (the kiosk shows the real house): the lights the show never touches. */
const notInShowNames = computed(() => (props.toolbar === 'full' ? lightsNotInShow(props.lights).map(light => light.name) : []));
const moveMode = ref(false);
const editSelection = ref<HouseEditSelection | null>(null);
const addOpen = ref(false);
const hudMessage = ref('');

let scene: HouseScene3D | null = null;
let intersection: IntersectionObserver | null = null;
let modelErrorTimer: ReturnType<typeof setTimeout> | null = null;
let hudMessageTimer: ReturnType<typeof setTimeout> | null = null;
let unsubscribeAssets: (() => void) | null = null;
let onVisibility: (() => void) | null = null;
let inView = true;

const handlePick = (pick: HousePick) => {
  if (pick.lightIds.length > 0) {
    // cycle through lights that share a fixture
    const current = pick.lightIds.indexOf(props.selectedLightId ?? '');
    emit('select-light', pick.lightIds[(current + 1) % pick.lightIds.length]);
    return;
  }
  emit('pick-anchor', { anchorId: pick.anchorId, fixtureId: pick.fixtureId });
};

const syncActive = () => {
  scene?.setActive(inView && !document.hidden);
};

const handleAdjust = (adjustment: HouseAdjustment) => {
  for (const lightId of adjustment.lightIds) {
    emit('adjust-light', {
      lightId,
      anchorId: adjustment.anchorId,
      position3d: adjustment.position3d,
      stripPoints3d: adjustment.stripPoints3d
    });
  }
};

// adjustments and added assets saved in another tab (designer ↔ kiosk)
const onStorage = (event: StorageEvent) => {
  if (event.key === ANCHOR_OVERRIDES_KEY || event.key === USER_ASSETS_KEY || event.key === null) scene?.reloadAdjustments();
};

watch(
  () => housePackState.packId,
  () => {
    const profile: MeshProfileId = currentMeshProfile();
    scene?.setMeshProfile(profile);
  }
);

onMounted(() => {
  if (!viewport.value) return;
  try {
    scene = new HouseScene3D(viewport.value, {
      garageSide: garageSide.value,
      meshProfile: currentMeshProfile(),
      pickEnabled: props.mode === 'edit',
      onPick: handlePick,
      onHover: info => {
        if (!info || !viewport.value) {
          hover.value = null;
          return;
        }
        const rect = viewport.value.getBoundingClientRect();
        const fixtureLights = props.lights.filter(light => info.lightIds.includes(light.id));
        hover.value = { label: hoverLabelWithShowState(info.label, fixtureLights), x: info.clientX - rect.left + 12, y: info.clientY - rect.top + 12 };
      },
      onEditSelection: selection => (editSelection.value = selection),
      onAdjust: handleAdjust,
      onAssetRemoved: anchorId => emit('asset-removed', anchorId)
    });
  } catch (error) {
    scene = null;
    webglError.value = error instanceof Error ? error.message : 'WebGL could not be initialised in this browser.';
    return;
  }

  scene.setLights(props.lights);
  scene.setStates(props.lightStates);
  scene.setSelectedLight(props.selectedLightId);

  intersection = new IntersectionObserver(entries => {
    inView = entries.some(e => e.isIntersecting);
    syncActive();
  });
  intersection.observe(viewport.value);
  onVisibility = syncActive;
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('storage', onStorage);
  unsubscribeAssets = subscribeUserAssets(() => scene?.reloadAdjustments());
});

onBeforeUnmount(() => {
  setHudTracking(false);
  window.removeEventListener('storage', onStorage);
  unsubscribeAssets?.();
  unsubscribeAssets = null;
  if (modelErrorTimer) clearTimeout(modelErrorTimer);
  if (hudMessageTimer) clearTimeout(hudMessageTimer);
  intersection?.disconnect();
  intersection = null;
  if (onVisibility) document.removeEventListener('visibilitychange', onVisibility);
  onVisibility = null;
  scene?.dispose();
  scene = null;
});

watch(() => props.lights, lights => scene?.setLights(lights), { deep: true });
watch(() => props.lightStates, states => scene?.setStates(states));
watch(() => props.selectedLightId, id => scene?.setSelectedLight(id));
watch(() => props.mode, mode => scene?.setPickEnabled(mode === 'edit'));

const setCameraPreset = (id: CameraPresetId) => scene?.setCameraPreset(id);

const toggleGarageSide = () => {
  garageSide.value = garageSide.value === 'left' ? 'right' : 'left';
  if (props.persistGarageSide) saveGarageSide(garageSide.value);
  scene?.setGarageSide(garageSide.value);
};

const showModelError = (message: string) => {
  modelError.value = message;
  if (modelErrorTimer) clearTimeout(modelErrorTimer);
  modelErrorTimer = setTimeout(() => (modelError.value = ''), 8000);
};

const onModelFile = async (event: Event) => {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file || !scene) return;
  if (!/\.(glb|gltf)$/i.test(file.name)) {
    showModelError('Choose a .glb or .gltf file.');
    return;
  }
  if (file.size > MAX_MODEL_BYTES) {
    showModelError('That model is too large (max 50 MB).');
    return;
  }
  const target = scene;
  loadingModel.value = true;
  modelError.value = '';
  try {
    await target.loadCustomModel(file);
    // the component may have unmounted (and disposed the scene) while the model was parsing
    if (!scene || scene !== target) return;
    hasCustomModel.value = scene.hasCustomModel();
  } catch (error) {
    if (!scene) return;
    const detail = error instanceof Error ? error.message : 'unsupported or corrupt file';
    showModelError(`Could not load model: ${detail}. .gltf files must be self-contained; prefer .glb.`);
  } finally {
    loadingModel.value = false;
  }
};

const useSplitLevelHouse = () => {
  scene?.useProceduralHouse();
  hasCustomModel.value = false;
  modelError.value = '';
};

// --- keep the ✋ panel inside the part of the 3D view that is on screen ---
// The 3D view is taller than a laptop window, so a panel pinned to its top or bottom edge can sit
// off screen. Track the visible slice of the view and size / offset the panel to fit inside it.
const HUD_MARGIN = 10;
const HUD_MIN_HEIGHT = 96;
const HUD_MIN_WIDTH = 120;
const hudStyle = ref<Record<string, string>>({});
let hudFrame = 0;
let hudTracking = false;
let hudResizeObserver: ResizeObserver | null = null;

const applyHudBounds = () => {
  hudFrame = 0;
  const el = viewport.value;
  if (!el || !moveMode.value) return;
  const rect = el.getBoundingClientRect();
  // clientWidth / clientHeight exclude scrollbars; the page can be wider than a phone window, so clamp both axes
  const windowWidth = Math.min(window.innerWidth, document.documentElement.clientWidth || window.innerWidth);
  const windowHeight = Math.min(window.innerHeight, document.documentElement.clientHeight || window.innerHeight);
  const visibleTop = Math.max(rect.top, 0);
  const visibleBottom = Math.min(rect.bottom, windowHeight);
  const visibleLeft = Math.max(rect.left, 0);
  const visibleRight = Math.min(rect.right, windowWidth);
  let next: Record<string, string> = {};
  // scrolled almost out of view: keep the stylesheet defaults
  if (
    visibleBottom - visibleTop >= HUD_MIN_HEIGHT + 2 * HUD_MARGIN &&
    visibleRight - visibleLeft >= HUD_MIN_WIDTH + 2 * HUD_MARGIN
  ) {
    next = {
      maxHeight: `${Math.floor(visibleBottom - visibleTop - 2 * HUD_MARGIN)}px`,
      left: `${Math.round(visibleLeft - rect.left + HUD_MARGIN)}px`,
      maxWidth: `${Math.floor(visibleRight - visibleLeft - 2 * HUD_MARGIN)}px`,
      ...(props.hudPlacement === 'bottom'
        ? { bottom: `${Math.round(rect.bottom - visibleBottom + HUD_MARGIN)}px` }
        : { top: `${Math.round(visibleTop - rect.top + HUD_MARGIN)}px` })
    };
  }
  const current = hudStyle.value;
  const same = Object.keys(next).length === Object.keys(current).length && Object.keys(next).every(k => next[k] === current[k]);
  if (!same) hudStyle.value = next;
};

const scheduleHudBounds = () => {
  if (!hudFrame) hudFrame = requestAnimationFrame(applyHudBounds);
};

const setHudTracking = (on: boolean) => {
  if (on === hudTracking) return;
  hudTracking = on;
  if (on) {
    window.addEventListener('scroll', scheduleHudBounds, { capture: true, passive: true });
    window.addEventListener('resize', scheduleHudBounds);
    // the view itself can change size (layout, side panels) without a window resize
    if (viewport.value && typeof ResizeObserver !== 'undefined') {
      hudResizeObserver = new ResizeObserver(scheduleHudBounds);
      hudResizeObserver.observe(viewport.value);
    }
    applyHudBounds();
  } else {
    window.removeEventListener('scroll', scheduleHudBounds, { capture: true });
    window.removeEventListener('resize', scheduleHudBounds);
    hudResizeObserver?.disconnect();
    hudResizeObserver = null;
    if (hudFrame) cancelAnimationFrame(hudFrame);
    hudFrame = 0;
    hudStyle.value = {};
  }
};

const toggleMoveMode = () => {
  if (!scene) return;
  moveMode.value = !moveMode.value;
  hover.value = null;
  if (!moveMode.value) addOpen.value = false;
  scene.setMoveMode(moveMode.value);
  setHudTracking(moveMode.value);
};

const flashHud = (message: string) => {
  hudMessage.value = message;
  if (hudMessageTimer) clearTimeout(hudMessageTimer);
  hudMessageTimer = setTimeout(() => (hudMessage.value = ''), 5000);
};

// --- 💡 assign a Home Assistant light to the selected item ---
const lightsStore = useLightsStore();
const haOptions = ref<EntityCapabilities[]>([]);
const haLoading = ref(false);
const assigning = ref(false);
const assignMessage = ref('');
const haOptionIds = computed(() => new Set(haOptions.value.map(e => e.entity_id)));
const lightOptions = computed(() => haOptions.value.filter(e => e.entity_id.startsWith('light.')));
// Home Assistant also exposes device settings as switches (LED, auto-update, pairing...). Hide those.
const SETTING_SWITCH = /(_led|auto_update|auto_off|bluetooth_pairing|headphone|privacy|status_light|child_lock|do_not_disturb|siren|record|motion_detection|ptz|hdr|alarm|volume)/;
const switchOptions = computed(() =>
  haOptions.value.filter(e => e.entity_id.startsWith('switch.') && !SETTING_SWITCH.test(e.entity_id))
);

/** The light that runs the selected 3D item (custom fixtures belong to exactly one light). */
const assignedLights = computed<Light[]>(() => {
  const selected = editSelection.value;
  if (!selected) return [];
  if (selected.fixtureId.startsWith('custom:')) return props.lights.filter(l => `custom:${l.id}` === selected.fixtureId);
  const ids = new Set(resolveLightPlacements(props.lights).filter(p => p.anchorId === selected.fixtureId).map(p => p.lightId));
  return props.lights.filter(l => ids.has(l.id));
});
/** The first light on the item: the one the Home Assistant light picker shows and changes. */
const assignedLight = computed<Light | undefined>(() => assignedLights.value[0]);
/** A light that also drives this item (for example two trees on one plug). */
const sharedLights = computed<Light[]>(() => {
  const selected = editSelection.value;
  if (!selected) return [];
  return props.lights.filter(l => cleanAlsoAnchorIds(l.alsoAnchorIds, l.anchorId).includes(selected.fixtureId));
});
const sharedWith = computed<Light | undefined>(() => sharedLights.value[0]);

/** Every light that runs the selected item, directly or by sharing its plug, for the panel's device line. */
const attachedDevices = computed<{ light: Light; shared: boolean }[]>(() => {
  const direct = assignedLights.value.map(light => ({ light, shared: false }));
  const taken = new Set(direct.map(d => d.light.id));
  return [...direct, ...sharedLights.value.filter(l => !taken.has(l.id)).map(light => ({ light, shared: true }))];
});

watch(editSelection, () => (assignMessage.value = ''));

const loadHaOptions = async () => {
  if (haLoading.value || haOptions.value.length > 0) return;
  const config = homeAssistantService.loadConfigFromStorage();
  if (!config) {
    assignMessage.value = 'Connect to Home Assistant first (⚙️ HA Connection).';
    return;
  }
  haLoading.value = true;
  try {
    homeAssistantService.initialize(config);
    haOptions.value = (await homeAssistantService.discoverEntityCapabilities()).sort((a, b) =>
      a.friendly_name.localeCompare(b.friendly_name)
    );
  } catch (error) {
    assignMessage.value = error instanceof Error ? error.message : 'Could not load lights from Home Assistant.';
  } finally {
    haLoading.value = false;
  }
};

const assignEntity = (entityId: string) => {
  const selected = editSelection.value;
  const entity = haOptions.value.find(e => e.entity_id === entityId);
  if (!selected || !entityId) return;
  assigning.value = true;
  try {
    // the kiosk shows built-in lights until the designer has its own; keep them when the first one is assigned
    if (lightsStore.lights.length === 0 && props.lights.length > 0) {
      lightsStore.replaceLights(props.lights.map(l => ({ ...l })));
      lightsStore.applyDefault3dPlacements();
    }
    const result = lightsStore.assignEntityToAnchor({
      anchorId: selected.fixtureId,
      entityId,
      name: entity?.friendly_name,
      type: entity?.inferred_type,
      supportedEffects: entity?.effect_list.length ? entity.effect_list : undefined,
      musicModeEntityId: entity?.music_mode_entity_id,
      supportedMusicModes: entity?.music_mode_options.length ? entity.music_mode_options : undefined
    });
    lightsStore.applyDefault3dPlacements();
    assignMessage.value = result.message;
  } finally {
    assigning.value = false;
  }
};

const LIMIT_MESSAGE = `You can add up to ${MAX_USER_ASSETS} assets. Delete one to add more.`;

const addAsset = (kind: House3dAssetKind) => {
  if (!scene) return;
  if (scene.addAsset(kind)) addOpen.value = false;
  else flashHud(LIMIT_MESSAGE);
};

const duplicateItem = () => {
  if (scene && !scene.duplicateEditItem()) flashHud(LIMIT_MESSAGE);
};

const renameItem = () => {
  const current = editSelection.value;
  if (!scene || !current?.userAdded) return;
  const name = window.prompt('Rename this asset:', current.label);
  if (name === null) return;
  if (!scene.renameEditItem(name)) flashHud('Enter a name (up to 60 characters).');
};

const deleteItem = () => {
  const current = editSelection.value;
  if (!scene || !current?.userAdded) return;
  if (window.confirm(`Delete "${current.label}"? Any light placed on it goes back to automatic placement.`)) scene.deleteEditItem();
};

const resetAll = () => {
  if (!scene) return;
  if (!window.confirm('Reset positions: put every moved or resized built-in fixture back where the house has it?')) return;
  const count = scene.userAssetCount();
  const removeAssets =
    count > 0 &&
    window.confirm(
      `Also delete the ${count} asset${count === 1 ? '' : 's'} you added with ➕ Add Asset?\n\nOK = delete them too. Cancel = keep them.`
    );
  scene.resetAllAdjustments(removeAssets);
};

defineExpose({ setCameraPreset, toggleGarageSide, garageSide, toggleMoveMode, moveMode });
</script>

<style scoped>
.house-preview-3d {
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: 100%;
  height: 100%;
}

.house-preview-3d.compact {
  gap: 0;
}

.assign-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
  margin-top: 6px;
}

.assign-row label {
  font-size: 12px;
  margin: 0;
}

.assign-row select {
  min-width: 220px;
  max-width: 100%;
  font-size: 12px;
  padding: 4px 6px;
  color-scheme: dark;
  background: #111a2e;
  color: #f1f5f9;
}

/* the open list is drawn by the browser: give it a dark background with light text so it is readable */
.assign-row select option,
.assign-row select optgroup {
  background: #111a2e;
  color: #f1f5f9;
}

.assign-row select option:disabled {
  color: #94a3b8;
}

.h3d-toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 16px;
  align-items: center;
}

.h3d-group {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.h3d-toolbar button.small,
.file-button.small {
  padding: 6px 12px;
  font-size: 12px;
}

.file-button {
  display: inline-flex;
  align-items: center;
  margin: 0;
  border-radius: 6px;
  cursor: pointer;
  background: #2c3e50;
  color: #fff;
  font-weight: 500;
  position: relative;
  overflow: hidden;
}

.file-button:hover {
  background: #34495e;
}

.file-button.disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.file-button input {
  position: absolute;
  inset: 0;
  opacity: 0;
  cursor: pointer;
  width: 100%;
}

.h3d-viewport {
  position: relative;
  width: 100%;
  min-height: 260px;
  border-radius: 12px;
  overflow: hidden;
  background: #070b18;
  border: 1px solid rgba(255, 255, 255, 0.08);
}

.compact .h3d-viewport {
  border: none;
  border-radius: 0;
  flex: 1;
}

.h3d-overlay {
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

.h3d-overlay.is-error strong {
  color: #ff9d9d;
}

.h3d-badge {
  position: absolute;
  left: 10px;
  right: 10px;
  bottom: 10px;
  padding: 8px 12px;
  border-radius: 6px;
  font-size: 12px;
  z-index: 3;
}

.h3d-not-in-show {
  position: absolute;
  right: 10px;
  top: 10px;
  max-width: calc(100% - 20px);
  padding: 4px 10px;
  border-radius: 6px;
  background: rgba(10, 14, 28, 0.85);
  border: 1px solid rgba(245, 158, 11, 0.6);
  color: #f59e0b;
  font-size: 12px;
  font-weight: 600;
  pointer-events: none;
  z-index: 3;
}

@media (max-width: 700px) {
  .h3d-not-in-show {
    top: auto;
    bottom: 10px;
  }
}

.h3d-badge.is-error {
  background: rgba(231, 76, 60, 0.9);
  color: #fff;
}

.h3d-tooltip {
  position: absolute;
  pointer-events: none;
  background: rgba(10, 14, 28, 0.92);
  border: 1px solid rgba(255, 255, 255, 0.2);
  color: #fff;
  padding: 4px 8px;
  border-radius: 4px;
  font-size: 12px;
  white-space: nowrap;
  z-index: 2;
}

.move-toggle.is-active {
  background: linear-gradient(135deg, #f6c445 0%, #e8913a 100%);
  color: #1b1b1b;
  font-weight: 600;
}

.h3d-edit-hud {
  position: absolute;
  left: 10px;
  max-width: calc(100% - 20px);
  max-height: calc(100% - 20px);
  overflow-y: auto;
  overscroll-behavior: contain;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  background: rgba(10, 14, 28, 0.88);
  border: 1px solid rgba(246, 196, 69, 0.45);
  border-radius: 8px;
  color: #e8e8e8;
  font-size: 12px;
  z-index: 4;
  backdrop-filter: blur(4px);
}

.h3d-edit-hud.at-top {
  top: 10px;
}

.hud-tag {
  margin-left: 4px;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(246, 196, 69, 0.18);
  color: #f6c445;
  font-size: 10px;
  font-weight: 600;
  text-transform: uppercase;
  vertical-align: middle;
}

.hud-actions button.danger {
  color: #ffb4a8;
}

.add-toggle.is-active {
  background: linear-gradient(135deg, #f6c445 0%, #e8913a 100%);
  color: #1b1b1b;
  font-weight: 600;
}

.asset-picker {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(124px, 1fr));
  gap: 4px;
  max-width: 560px;
}

.asset-picker .asset-option {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 8px;
  font-size: 12px;
  text-align: left;
  white-space: nowrap;
}

.asset-icon {
  font-size: 15px;
  line-height: 1;
}

.hud-note.is-warn {
  color: #ffcf7a;
}

.h3d-edit-hud.at-bottom {
  bottom: 10px;
}

.hud-label {
  font-size: 13px;
  color: #f6c445;
}

.hud-note {
  color: #c8d0e0;
}

.hud-device {
  color: #c8d0e0;
  overflow-wrap: anywhere;
}

.hud-device strong {
  color: #fff;
}

.hud-device code {
  margin-left: 4px;
  padding: 1px 5px;
  border-radius: 4px;
  background: rgba(255, 255, 255, 0.08);
  color: #c8d0e0;
  font-size: 11px;
}

.hud-device-item {
  display: inline-block;
  margin-right: 10px;
}

.hud-device-item em {
  color: #94a3b8;
  font-style: normal;
  font-size: 11px;
}

.hud-device.is-empty {
  color: #ffcf7a;
}

.hud-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.hud-actions button.small {
  padding: 5px 10px;
  font-size: 12px;
}

.h3d-hint {
  position: absolute;
  left: 10px;
  top: 10px;
  max-width: calc(100% - 20px);
  background: rgba(10, 14, 28, 0.7);
  color: #c8d0e0;
  padding: 4px 8px;
  border-radius: 4px;
  font-size: 11px;
  pointer-events: none;
  z-index: 2;
}
</style>
