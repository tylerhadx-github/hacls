<template>
  <div class="light-canvas-container">
    <div class="card">
      <h2>Step 2: Configure Your Lights</h2>
      <p class="description">
        Add your lights and position them on the canvas to match your outdoor layout.
      </p>

      <div class="canvas-section">
        <div class="canvas-column">
          <div class="view-toggle" role="tablist" aria-label="Layout view">
            <button
              role="tab"
              :class="{ active: viewMode === '3d' }"
              :aria-selected="viewMode === '3d'"
              @click="viewMode = '3d'"
            >
              🏠 3D Split-Level House
            </button>
            <button
              role="tab"
              :class="{ active: viewMode === '2d' }"
              :aria-selected="viewMode === '2d'"
              @click="viewMode = '2d'"
            >
              📐 2D Layout Grid
            </button>
          </div>

          <div v-if="viewMode === '3d'" class="house-3d-wrapper">
            <HaLiveToggle :lights="lightsStore.lights" :active="active" @update:states="liveStates = $event" />
            <HousePreview3D
              :lights="lightsStore.lights"
              :selected-light-id="lightsStore.selectedLightId"
              :light-states="liveStates ?? placementStates"
              mode="edit"
              height="560px"
              @select-light="lightsStore.selectLight($event)"
              @pick-anchor="onPickAnchor"
              @adjust-light="lightsStore.adjustLight3d($event.lightId, $event)"
              @asset-removed="lightsStore.resetLightsForAnchor($event)"
            />
            <p class="view-help">
              Orbit with the mouse, scroll to zoom. Click a light to select it; with a light selected, click another
              fixture to move it there. Configured lights glow warm white; the selected light glows brighter.
            </p>
            <div v-if="lightsStore.selectedLight" class="selected-placement">
              <div class="selected-placement-header">
                <strong>{{ lightsStore.selectedLight.name }}</strong>
                <span class="selected-entity">{{ lightsStore.selectedLight.entityId }}</span>
              </div>
              <Placement3dFields
                :model-value="selectedPlacementForm"
                @update:model-value="onSelectedPlacementChange"
              />
            </div>
          </div>

          <div v-else class="canvas-wrapper">
            <canvas
              ref="canvas"
              class="light-canvas"
              @mousedown="handleMouseDown"
              @mousemove="handleMouseMove"
              @mouseup="handleMouseUp"
              @mouseleave="handleMouseUp"
            ></canvas>
          </div>
        </div>

        <div class="controls-panel">
          <div class="add-light-section">
            <h3>Add Lights</h3>
            
            <div class="import-section">
              <button @click="showImportDialog = !showImportDialog" class="secondary">
                {{ showImportDialog ? '✕ Close Import' : '📥 Import from HA' }}
              </button>
              
              <div v-if="showImportDialog" class="import-dialog">
                <div class="ha-browse">
                  <button class="secondary" :disabled="browseLoading" @click="loadHaEntities">
                    {{ browseLoading ? '⏳ Loading…' : haEntities.length ? '↻ Reload from Home Assistant' : '🔍 Browse lights in Home Assistant' }}
                  </button>
                  <p v-if="browseError" class="import-help browse-error">{{ browseError }}</p>
                  <template v-if="haEntities.length">
                    <ShowLightScanPanel :key="scanEpoch" :known-entity-ids="haEntityIds" :added-entity-ids="addedEntityIds" @apply="onScanApply" />
                    <input v-model="browseFilter" type="text" class="browse-filter" placeholder="Filter by name or entity ID (e.g. strip, deer, h6)" />
                    <div class="browse-actions">
                      <button class="secondary small" @click="selectAllVisible">Select all shown</button>
                      <button class="secondary small" @click="selectedEntityIds.clear()">Clear</button>
                      <span class="import-help">{{ visibleHaEntities.length }} shown · {{ selectedEntityIds.size }} selected</span>
                    </div>
                    <div class="browse-list">
                      <label
                        v-for="entity in visibleHaEntities"
                        :key="entity.entity_id"
                        class="browse-row"
                        :class="{ added: isAlreadyAdded(entity.entity_id) }"
                      >
                        <input
                          type="checkbox"
                          :disabled="isAlreadyAdded(entity.entity_id)"
                          :checked="selectedEntityIds.has(entity.entity_id)"
                          @change="toggleEntity(entity.entity_id)"
                        />
                        <span class="browse-text">
                          <strong>{{ entity.friendly_name }}</strong>
                          <small>{{ entity.entity_id }} · {{ getLightIcon(entity.inferred_type) }}{{ isAlreadyAdded(entity.entity_id) ? ' · already added' : '' }}</small>
                        </span>
                        <span v-if="showUsage.get(entity.entity_id)" class="usage-badge" :title="SHOW_HEURISTIC_TEXT">
                          used in {{ showUsage.get(entity.entity_id) }} {{ showUsage.get(entity.entity_id) === 1 ? 'script' : 'scripts' }}
                        </span>
                      </label>
                    </div>
                    <button :disabled="selectedEntityIds.size === 0" @click="reviewSelectedEntities">
                      Review {{ selectedEntityIds.size }} selected
                    </button>
                  </template>
                </div>
                <div class="divider">OR</div>
                <p class="import-help">
                  Paste your Home Assistant entity IDs (one per line) OR paste the JSON from HA Developer Tools:
                </p>
                <textarea
                  v-model="importText"
                  rows="8"
                  placeholder="Option 1 - Entity IDs:&#10;light.front_tree&#10;light.back_porch&#10;switch.geeni_socket&#10;&#10;Option 2 - Paste HA JSON directly"
                  class="import-textarea"
                ></textarea>
                <button @click="parseAndShowConfig" :disabled="!importText.trim()">
                  Parse & Configure
                </button>
                <p class="import-note">
                  💡 Tip: Automatically detects strips (Govee Strip), h6xxx models (Govee Bulb), and geeni switches! You can change the type for each light.
                </p>
              </div>
            </div>
            
            <div class="divider">OR</div>
            
            <div class="form-group">
              <label>Light Name</label>
              <input v-model="newLight.name" type="text" placeholder="Front Tree" />
            </div>
            <div class="form-group">
              <label>Entity ID</label>
              <input v-model="newLight.entityId" type="text" placeholder="light.front_tree" />
            </div>
            <div class="form-group">
              <label>Light Type</label>
              <select v-model="newLight.type">
                <option value="lifx_bulb">Lifx Bulb (RGB)</option>
                <option value="govee_strip">Govee Strip (RGB with Segments)</option>
                <option value="govee_strip_white">Govee Strip (White Only)</option>
                <option value="govee_bulb">Govee Bulb (RGB - H6xxx)</option>
                <option value="geenio_socket">Geenio Socket (On/Off)</option>
              </select>
            </div>
            <div v-if="newLight.type === 'govee_strip'" class="form-group">
              <label>
                <input type="checkbox" v-model="newLight.hasSegments" />
                This strip has individually addressable segments
              </label>
              <div v-if="newLight.hasSegments" class="segment-count">
                <label>Number of Segments</label>
                <input v-model.number="newLight.segmentCount" type="number" min="1" max="100" placeholder="60" />
                <small>Typical Govee strips have 15-60 segments</small>
                <label style="margin-top: 8px;">Segment Direction</label>
                <select v-model="newLight.segmentDirection">
                  <option value="left-to-right">Left to Right (0-60)</option>
                  <option value="right-to-left">Right to Left (60-0)</option>
                </select>
                <small>Direction that segments are numbered</small>
              </div>
            </div>
            <Placement3dFields v-model="newLight.placement" />
            <div class="form-group">
              <label>Transport</label>
              <select v-model="newLight.transportType">
                <option value="">Auto ({{ transportLabel(getDefaultTransportType(newLight.type)) }})</option>
                <option v-for="option in transportOptions" :key="option.value" :value="option.value">
                  {{ option.label }}
                </option>
              </select>
            </div>
            <div v-if="isGoveeType(newLight.type)" class="form-group">
              <label>Music Mode Entity (optional)</label>
              <input v-model="newLight.musicModeEntityId" type="text" placeholder="select.<device>_music_mode" />
            </div>
            <button @click="addLight" :disabled="!canAddLight">
              Add Single Light
            </button>
          </div>

          <div class="lights-list">
            <div class="lights-list-header">
              <h3>Your Lights ({{ lightsStore.lights.length }})</h3>
              <button 
                v-if="lightsStore.lights.length > 0" 
                @click="clearSavedConfiguration" 
                class="danger small"
                title="Clear saved configuration"
              >
                🗑️ Clear Saved
              </button>
            </div>
            <div class="sync-section">
              <div class="sync-buttons">
                <button
                  @click="syncCapabilitiesFromHA"
                  class="secondary small sync-button"
                  :disabled="syncingCapabilities || lightsStore.lights.length === 0"
                >
                  {{ syncingCapabilities ? '⏳ Syncing...' : '🔄 Sync Effects & Scenes from HA' }}
                </button>
                <button @click="showHaModal = true" class="secondary small ha-button" title="Home Assistant URL and access token">
                  ⚙️ HA Connection
                </button>
              </div>
              <div v-if="syncStatus" class="sync-status" :class="syncStatus.kind">
                {{ syncStatus.message }}
              </div>
            </div>
            <div v-if="notInShowLights.length > 0" class="not-in-show-note" data-testid="not-in-show-note" role="status">
              <strong>{{ notInShowLights.length }} light{{ notInShowLights.length === 1 ? '' : 's' }} not in the show:</strong>
              {{ notInShowLights.map(l => l.name).join(', ') }}. The show never touches
              {{ notInShowLights.length === 1 ? 'it' : 'them' }}: no cues, no turn-on at the start, no turn-off at the end, not in the call count.
              Regenerate the show in Step 3 after changing this.
            </div>
            <div v-if="lightsStore.lights.length === 0" class="empty-state">
              No lights added yet. Add your first light above!
            </div>
            <div v-else class="light-items">
              <div
                v-for="light in lightsStore.lights"
                :key="light.id"
                class="light-item"
                :class="{ selected: lightsStore.selectedLightId === light.id, 'not-in-show': !isInShow(light) }"
                :data-testid="`light-item-${light.entityId}`"
                @click="lightsStore.selectLight(light.id)"
              >
                <div class="light-icon" :class="{ 'strip-icon': isStripType(light.type) }">
                  {{ getLightIcon(light.type) }}
                </div>
                <div class="light-info">
                  <div class="light-name">
                    {{ light.name }}
                    <span v-if="isStripType(light.type)" class="strip-badge" title="LED Strip">
                      📏
                    </span>
                    <span v-if="light.hasSegments" class="segment-badge" :title="`${light.segmentCount} segments`">
                      ⚡{{ light.segmentCount }}
                    </span>
                    <span
                      v-if="light.supportedEffects?.length || light.supportedMusicModes?.length"
                      class="segment-badge"
                      :title="`${light.supportedEffects?.length || 0} effects, ${light.supportedMusicModes?.length || 0} music modes from HA`"
                    >
                      ✨{{ (light.supportedEffects?.length || 0) + (light.supportedMusicModes?.length || 0) }}
                    </span>
                  </div>
                  <div class="light-entity">{{ light.entityId }}</div>
                  <div class="in-show-row">
                    <label
                      class="in-show-switch"
                      :class="{ off: !isInShow(light) }"
                      :title="isInShow(light) ? 'In the show. Uncheck to leave this light out of every show without deleting it.' : 'Not in the show. Check to include it again.'"
                      @click.stop
                    >
                      <input
                        type="checkbox"
                        :checked="isInShow(light)"
                        :data-testid="`in-show-${light.entityId}`"
                        :aria-label="`${light.name} in show`"
                        @change="setInShow(light.id, ($event.target as HTMLInputElement).checked)"
                      />
                      In show
                    </label>
                    <span
                      v-if="!isInShow(light)"
                      class="not-in-show-badge"
                      data-testid="not-in-show-badge"
                      title="Switched off: no show touches this light (no cues, no turn-on, no turn-off). It stays here, in the 3D house and in scans."
                    >
                      NOT IN SHOW
                    </span>
                  </div>
                </div>
                <button
                  class="secondary"
                  @click.stop="openEditDialog(light.id)"
                  title="Edit light"
                >
                  ✏️
                </button>
                <button
                  class="danger"
                  @click.stop="deleteLight(light.id)"
                  title="Delete light"
                >
                  ×
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- Import Configuration Dialog -->
    <div v-if="showImportConfigDialog" class="modal-overlay" @click.self="showImportConfigDialog = false">
      <div class="modal-content import-config-modal">
        <div class="modal-header">
          <h3>Configure Imported Lights</h3>
          <button class="modal-close" @click="showImportConfigDialog = false">×</button>
        </div>
        <div class="modal-body">
          <p class="config-help">
            Review and configure each light. Set the correct type (LED Bulb vs LED Strip) to enable advanced effects.
          </p>
          <div class="config-lights-list">
            <div
              v-for="(light, index) in pendingLights"
              :key="index"
              class="config-light-item"
            >
              <div class="config-light-header">
                <div class="config-light-icon">{{ getLightIcon(light.type) }}</div>
                <div class="config-light-info">
                  <input
                    v-model="light.name"
                    type="text"
                    class="config-light-name"
                    placeholder="Light name"
                  />
                  <div class="config-light-entity">{{ light.entityId }}</div>
                </div>
              </div>
              <div class="config-light-fields">
                <div class="form-group">
                  <label>Light Type</label>
                  <select v-model="light.type" @change="onLightTypeChange(light)">
                    <option :value="LightType.LifxBulb">Lifx Bulb (RGB)</option>
                    <option :value="LightType.GoveeStrip">Govee Strip (RGB with Segments)</option>
                    <option :value="LightType.GoveeStripWhite">Govee Strip (White Only)</option>
                    <option :value="LightType.GoveeBulb">Govee Bulb (RGB - H6xxx)</option>
                    <option :value="LightType.GeenioSocket">Geenio Socket (On/Off)</option>
                  </select>
                </div>
                <div v-if="light.type === LightType.GoveeStrip || light.type === LightType.GoveeStripWhite" class="form-group">
                  <label>
                    <input type="checkbox" v-model="light.hasSegments" />
                    Has individually addressable segments
                  </label>
                  <div v-if="light.hasSegments" class="segment-count">
                    <label>Number of Segments</label>
                    <input
                      v-model.number="light.segmentCount"
                      type="number"
                      min="1"
                      max="100"
                      placeholder="60"
                    />
                    <small>Typical Govee strips have 15-60 segments</small>
                    <label style="margin-top: 8px;">Segment Direction</label>
                    <select v-model="light.segmentDirection">
                      <option value="left-to-right">Left to Right (0-60)</option>
                      <option value="right-to-left">Right to Left (60-0)</option>
                    </select>
                    <small>Direction that segments are numbered</small>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
        <div class="modal-footer">
          <button class="secondary" @click="showImportConfigDialog = false">Cancel</button>
          <button @click="confirmImport">Confirm Import ({{ pendingLights.length }})</button>
        </div>
      </div>
    </div>

    <!-- Edit Light Dialog -->
    <div v-if="editingLightId" class="modal-overlay" @click.self="editingLightId = null">
      <div class="modal-content edit-light-modal">
        <div class="modal-header">
          <h3>Edit Light</h3>
          <button class="modal-close" @click="editingLightId = null">×</button>
        </div>
        <div class="modal-body">
          <div class="form-group">
            <label>Light Name</label>
            <input v-model="editLight.name" type="text" placeholder="Front Tree" />
          </div>
          <div class="form-group">
            <label>Entity ID</label>
            <input v-model="editLight.entityId" type="text" placeholder="light.front_tree" readonly />
            <small>Entity ID cannot be changed</small>
          </div>
          <div class="form-group">
            <label>Light Type</label>
            <select v-model="editLight.type" @change="onEditLightTypeChange">
              <option :value="LightType.LifxBulb">Lifx Bulb (RGB)</option>
              <option :value="LightType.GoveeStrip">Govee Strip (RGB with Segments)</option>
              <option :value="LightType.GoveeStripWhite">Govee Strip (White Only)</option>
              <option :value="LightType.GoveeBulb">Govee Bulb (RGB - H6xxx)</option>
              <option :value="LightType.GeenioSocket">Geenio Socket (On/Off)</option>
            </select>
          </div>
          <div v-if="editLight.type === LightType.GoveeStrip || editLight.type === LightType.GoveeStripWhite" class="form-group">
            <label>
              <input type="checkbox" v-model="editLight.hasSegments" />
              This strip has individually addressable segments
            </label>
            <div v-if="editLight.hasSegments" class="segment-count">
              <label>Number of Segments</label>
              <input v-model.number="editLight.segmentCount" type="number" min="1" max="100" placeholder="60" />
              <small>Typical Govee strips have 15-60 segments</small>
              <label style="margin-top: 8px;">Segment Direction</label>
              <select v-model="editLight.segmentDirection">
                <option value="left-to-right">Left to Right (0-60)</option>
                <option value="right-to-left">Right to Left (60-0)</option>
              </select>
              <small>Direction that segments are numbered</small>
            </div>
          </div>
          <div class="form-group" data-testid="edit-in-show-field">
            <label>
              <input type="checkbox" v-model="editLight.inShow" data-testid="edit-in-show" />
              In show
            </label>
            <small v-if="editLight.inShow">Included in every generated show and export.</small>
            <small v-else class="not-in-show-help">
              Not in the show: no cues, no turn-on at the start and no turn-off at the end of an exported script, not counted in
              the call estimate. The light stays in your list, the 3D house and scans, and keeps its settings below.
            </small>
          </div>
          <div class="form-group" data-testid="edit-pulse-band-field">
            <label for="edit-pulse-band">Pulse band</label>
            <select id="edit-pulse-band" v-model="editLight.pulseBand" data-testid="edit-pulse-band">
              <option value="">Automatic (by light size)</option>
              <option value="bass">Bass (kick, bass notes)</option>
              <option value="mid">Mid (bells, melody)</option>
              <option value="high">High (hi-hat, chimes)</option>
              <option value="all">All notes</option>
            </select>
            <small>Which part of the music this light flashes with in Pulse Lock. Used only when Band routing in Step 3 is Auto or Manual.</small>
          </div>
          <Placement3dFields v-model="editLight.placement" />
          <div class="form-group">
            <label>Transport</label>
            <select v-model="editLight.transportType">
              <option value="">Auto ({{ transportLabel(getDefaultTransportType(editLight.type)) }})</option>
              <option v-for="option in transportOptions" :key="option.value" :value="option.value">
                {{ option.label }}
              </option>
            </select>
            <small>Cloud devices get cues spaced at least 2 s apart; relays at least 0.5 s.</small>
          </div>
          <div v-if="editLight.type === LightType.GoveeStrip" class="form-group" data-testid="scene-entity-field">
            <label for="edit-scene-entity">Scene entity (cloud)</label>
            <select id="edit-scene-entity" v-model="editLight.sceneEntityId" :disabled="sceneLoading">
              <option value="">None (scenes use the local entity)</option>
              <option v-for="option in sceneOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
            </select>
            <button type="button" class="secondary small" :disabled="sceneLoading" @click="loadSceneEntities">
              {{ sceneLoading ? 'Loading...' : 'Load from Home Assistant' }}
            </button>
            <small>
              The Home Assistant light (wez/govee2mqtt) for this same physical strip, with 100 or more scenes. Scene cues go there
              through the Govee cloud (at least 2 s apart); solid colours stay on {{ editLight.entityId }}. Optional.
              <span v-if="sceneStatus" class="scene-entity-status">{{ sceneStatus }}</span>
            </small>
          </div>
          <div v-if="isGoveeType(editLight.type)" class="form-group">
            <label>Music Mode Entity (optional)</label>
            <input v-model="editLight.musicModeEntityId" type="text" placeholder="select.<device>_music_mode" />
            <small>wez/govee2mqtt music mode select. Leave empty to send the mode as a light effect.</small>
          </div>
        </div>
        <div class="modal-footer">
          <button class="secondary" @click="editingLightId = null">Cancel</button>
          <button @click="saveEditLight">Save Changes</button>
        </div>
      </div>
    </div>

    <HaConnectionModal v-if="showHaModal" @close="showHaModal = false" />
  </div>
</template>

<script setup lang="ts">
import { ref, shallowRef, reactive, onMounted, onUnmounted, watch, computed, nextTick, defineAsyncComponent } from 'vue';
import { useLightsStore } from '../stores/lightsStore';
import { LightType, getDefaultTransportType, isGoveeType, type Light, type TransportType } from '../types/models';
import { cleanSceneNames, isSceneEntityCandidate, isSceneEntityId } from '../services/stripScenes';
import { isInShow, lightsNotInShow, notInShowLabel } from '../services/lightsInShow';
import type { PulseBand } from '../services/pulseExtractor';
import { drawLabelBlocks, layoutLabelBlocks, type LabelBlock, type LabelLine } from '../services/labelLayout';
import { homeAssistantService, type EntityCapabilities } from '../services/homeAssistantService';
import ShowLightScanPanel from './ShowLightScanPanel.vue';
import { SHOW_HEURISTIC_TEXT } from '../services/showLightScanner';
import {
  buildPlacementForAnchor,
  emptyPlacement3dForm,
  placement3dFormFromLight,
  placement3dFormToLightFields,
  type Light3dStates,
  type Placement3dForm,
  type Vec3
} from '../services/houseAnchors3d';
import Placement3dFields from './Placement3dFields.vue';
import HaConnectionModal from './HaConnectionModal.vue';
import HaLiveToggle from './HaLiveToggle.vue';

// Loaded on demand so three.js (separate vendor chunk) is fetched only when the 3D view mounts.
const HousePreview3D = defineAsyncComponent(() => import('./HousePreview3D.vue'));

withDefaults(
  defineProps<{
    /** False while this step is hidden, so the Live toggle stops polling. */
    active?: boolean;
  }>(),
  { active: true }
);

const VIEW_MODE_KEY = 'audioanalyzer_lightcanvas_view';
const loadViewMode = (): '3d' | '2d' => {
  try {
    return localStorage.getItem(VIEW_MODE_KEY) === '2d' ? '2d' : '3d';
  } catch {
    return '3d';
  }
};

const viewMode = ref<'3d' | '2d'>(loadViewMode());
const showHaModal = ref(false);

const lightsStore = useLightsStore();
const notInShowLights = computed(() => lightsNotInShow(lightsStore.lights));
const setInShow = (id: string, inShow: boolean) => lightsStore.setInShow(id, inShow);
const canvas = ref<HTMLCanvasElement | null>(null);
const ctx = ref<CanvasRenderingContext2D | null>(null);

const transportOptions: Array<{ value: TransportType; label: string }> = [
  { value: 'local_lan', label: 'Local LAN (Fast Beat Sync)' },
  { value: 'cloud_iot', label: 'Cloud / IoT (Rate-Limited >= 2s)' },
  { value: 'relay_switch', label: 'Smart Plug Relay' }
];

const transportLabel = (transport: TransportType): string =>
  transportOptions.find(o => o.value === transport)?.label ?? transport;

const newLight = ref({
  name: '',
  entityId: '',
  type: LightType.LifxBulb,
  hasSegments: false,
  segmentCount: 60,
  segmentDirection: 'left-to-right' as 'left-to-right' | 'right-to-left',
  transportType: '' as TransportType | '',
  musicModeEntityId: '',
  placement: emptyPlacement3dForm()
});

const syncingCapabilities = ref(false);
const syncStatus = ref<{ kind: 'success' | 'error' | 'info'; message: string } | null>(null);

const draggingLightId = ref<string | null>(null);
const dragOffset = ref({ x: 0, y: 0 });
const showImportDialog = ref(false);
const importText = ref('');
const showImportConfigDialog = ref(false);
const pendingLights = ref<Array<{
  entityId: string;
  name: string;
  type: LightType;
  hasSegments: boolean;
  segmentCount?: number;
  segmentDirection?: 'left-to-right' | 'right-to-left';
  // Filled when picked from the live Home Assistant list
  supportedEffects?: string[];
  musicModeEntityId?: string;
  supportedMusicModes?: string[];
  transportType?: TransportType;
}>>([]);

// Live "Browse Home Assistant" picker
const haEntities = ref<EntityCapabilities[]>([]);
const browseLoading = ref(false);
const browseError = ref('');
const browseFilter = ref('');
const selectedEntityIds = reactive(new Set<string>());

const isAlreadyAdded = (entityId: string) => lightsStore.lights.some(l => l.entityId === entityId);

const visibleHaEntities = computed(() => {
  const q = browseFilter.value.trim().toLowerCase();
  return haEntities.value
    .filter(e => !q || e.entity_id.toLowerCase().includes(q) || e.friendly_name.toLowerCase().includes(q))
    .sort((a, b) => a.friendly_name.localeCompare(b.friendly_name));
});

const toggleEntity = (entityId: string) => {
  if (selectedEntityIds.has(entityId)) selectedEntityIds.delete(entityId);
  else selectedEntityIds.add(entityId);
};

const selectAllVisible = () => {
  visibleHaEntities.value.forEach(e => {
    if (!isAlreadyAdded(e.entity_id)) selectedEntityIds.add(e.entity_id);
  });
};

// "Select lights used by my shows": ShowLightScanPanel does the read-only scan and reports usage per entity.
const showUsage = reactive(new Map<string, number>());
const scanEpoch = ref(0);
const haEntityIds = computed(() => haEntities.value.map(entity => entity.entity_id));
const addedEntityIds = computed(() => haEntityIds.value.filter(isAlreadyAdded));

const onScanApply = (usage: Map<string, number>) => {
  showUsage.clear();
  selectedEntityIds.clear();
  usage.forEach((count, entityId) => {
    showUsage.set(entityId, count);
    if (!isAlreadyAdded(entityId)) selectedEntityIds.add(entityId);
  });
};
const loadHaEntities = async () => {
  const haConfig = homeAssistantService.loadConfigFromStorage();
  if (!haConfig) {
    browseError.value = 'Home Assistant is not connected yet. Use Connect to Home Assistant on the first step, then try again.';
    return;
  }
  browseLoading.value = true;
  browseError.value = '';
  showUsage.clear();
  scanEpoch.value += 1;
  try {
    homeAssistantService.initialize(haConfig);
    haEntities.value = await homeAssistantService.discoverEntityCapabilities();
    if (haEntities.value.length === 0) browseError.value = 'Home Assistant returned no light or switch entities.';
  } catch (error: any) {
    browseError.value = error?.message || 'Could not load entities from Home Assistant.';
  } finally {
    browseLoading.value = false;
  }
};

const friendlyNameFor = (entity: EntityCapabilities) => {
  const name = entity.friendly_name?.trim();
  return name && name !== entity.entity_id ? name : entity.entity_id.split('.')[1].replace(/_/g, ' ');
};

const reviewSelectedEntities = () => {
  pendingLights.value = haEntities.value
    .filter(e => selectedEntityIds.has(e.entity_id) && !isAlreadyAdded(e.entity_id))
    .map(e => {
      const isStrip = e.inferred_type === LightType.GoveeStrip || e.inferred_type === LightType.GoveeStripWhite;
      return {
        entityId: e.entity_id,
        name: friendlyNameFor(e),
        type: e.inferred_type,
        hasSegments: isStrip,
        segmentCount: isStrip ? 60 : undefined,
        segmentDirection: isStrip ? ('left-to-right' as const) : undefined,
        supportedEffects: e.effect_list.length > 0 ? e.effect_list : undefined,
        musicModeEntityId: e.music_mode_entity_id,
        supportedMusicModes: e.music_mode_options.length > 0 ? e.music_mode_options : undefined
        // transport stays on Auto so it keeps following the light type if you change it
      };
    });
  if (pendingLights.value.length > 0) showImportConfigDialog.value = true;
};
const editingLightId = ref<string | null>(null);
const editLight = ref({
  name: '',
  entityId: '',
  type: LightType.LifxBulb,
  hasSegments: false,
  segmentCount: 60 as number | undefined,
  segmentDirection: 'left-to-right' as 'left-to-right' | 'right-to-left',
  transportType: '' as TransportType | '',
  musicModeEntityId: '',
  sceneEntityId: '',
  inShow: true,
  pulseBand: '' as PulseBand | '',
  placement: emptyPlacement3dForm()
});

// Scene entity (cloud) picker in the light editor: HA lights that report 100+ effects and are not per-segment lights.
const sceneEntities = ref<EntityCapabilities[]>([]);
const sceneLoading = ref(false);
const sceneStatus = ref('');
const sceneOptions = computed(() => {
  const own = editLight.value.entityId;
  const current = editLight.value.sceneEntityId;
  const options = sceneEntities.value
    .filter(entity => entity.entity_id !== own && isSceneEntityCandidate(entity))
    .sort((a, b) => a.friendly_name.localeCompare(b.friendly_name))
    .map(entity => ({ value: entity.entity_id, label: `${friendlyNameFor(entity)} (${entity.entity_id}, ${cleanSceneNames(entity.effect_list).length} scenes)` }));
  if (current && !options.some(option => option.value === current)) {
    options.unshift({ value: current, label: `${current} (current, not found in the loaded list)` });
  }
  return options;
});
const loadSceneEntities = async () => {
  const haConfig = homeAssistantService.loadConfigFromStorage();
  if (!haConfig || !haConfig.url || !haConfig.token) {
    sceneStatus.value = 'Home Assistant is not connected yet.';
    return;
  }
  sceneLoading.value = true;
  sceneStatus.value = '';
  try {
    if (!homeAssistantService.isInitialized()) homeAssistantService.initialize(haConfig);
    sceneEntities.value = await homeAssistantService.discoverEntityCapabilities();
    const found = sceneEntities.value.filter(isSceneEntityCandidate).length;
    sceneStatus.value = found > 0 ? `${found} scene light${found === 1 ? '' : 's'} found.` : 'No light with 100 or more scenes was found.';
  } catch (error: any) {
    sceneStatus.value = error?.message || 'Could not load lights from Home Assistant.';
  } finally {
    sceneLoading.value = false;
  }
};

const selectedPlacementForm = computed<Placement3dForm>(() =>
  lightsStore.selectedLight ? placement3dFormFromLight(lightsStore.selectedLight) : emptyPlacement3dForm()
);

const onSelectedPlacementChange = (form: Placement3dForm) => {
  const light = lightsStore.selectedLight;
  if (!light) return;
  lightsStore.updateLight(light.id, placement3dFormToLightFields(form, light));
  lightsStore.applyDefault3dPlacements();
};

/** Click an unassigned fixture in 3D with a light selected to move that light there. */
const onPickAnchor = ({ anchorId }: { anchorId: string }) => {
  const light = lightsStore.selectedLight;
  if (!light) return;
  lightsStore.updateLight(light.id, buildPlacementForAnchor(anchorId));
};

// Real Home Assistant state from the Live toggle; null shows the placement glow below instead.
const liveStates = shallowRef<Light3dStates | null>(null);

// In 3D mode, configured lights glow warm white and the selected one brighter.
const placementStates = computed<Light3dStates>(() => {
  const states: Light3dStates = {};
  for (const light of lightsStore.lights) {
    const selected = light.id === lightsStore.selectedLightId;
    states[light.id] = {
      color: selected ? { r: 255, g: 232, b: 150 } : { r: 255, g: 205, b: 150 },
      brightness: selected ? 100 : 65,
      isOn: true
    };
  }
  return states;
});

/** Front-elevation projection of a 3D placement onto the 2D grid (keeps wipes meaningful). */
const projectTo2d = (p: Vec3): { x: number; y: number } => {
  const w = lightsStore.canvasSize.width || 800;
  const h = lightsStore.canvasSize.height || 600;
  const k = (w * 0.85) / 20;
  return { x: w / 2 + (p.x - 0.7) * k, y: h * 0.85 - p.y * k * 1.2 };
};

watch(viewMode, mode => {
  try {
    localStorage.setItem(VIEW_MODE_KEY, mode);
  } catch {
    // preference simply is not remembered
  }
  if (mode === '2d') {
    ctx.value = null;
    nextTick(initCanvas);
  }
});

const canAddLight = computed(() => {
  return newLight.value.name.trim() !== '' && newLight.value.entityId.trim() !== '';
});

const getLightIcon = (type: LightType): string => {
  const icons = {
    [LightType.LifxBulb]: '💡',
    [LightType.GoveeStrip]: '🌈', // LED Strip - distinct icon
    [LightType.GoveeStripWhite]: '⚡', // LED Strip White - distinct icon
    [LightType.GoveeBulb]: '💡',
    [LightType.GeenioSocket]: '🔌'
  };
  return icons[type] || '💡';
};

const isStripType = (type: LightType): boolean => {
  return type === LightType.GoveeStrip || type === LightType.GoveeStripWhite;
};

const getLightColor = (type: LightType): string => {
  const colors = {
    [LightType.LifxBulb]: '#667eea',
    [LightType.GoveeStrip]: '#f093fb',
    [LightType.GoveeStripWhite]: '#ffffff',
    [LightType.GoveeBulb]: '#4facfe',
    [LightType.GeenioSocket]: '#8fa4b8' // neutral grey-blue: switches have no colour
  };
  return colors[type] || '#667eea';
};

const initCanvas = () => {
  if (viewMode.value === '3d') return; // 2D canvas is not mounted in 3D mode
  if (!canvas.value) {
    console.log('Canvas element not found');
    return;
  }
  
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.value.getBoundingClientRect();
  
  // Check if canvas has valid size
  if (rect.width === 0 || rect.height === 0) {
    console.log('Canvas has zero size, retrying...', rect);
    // Retry after a short delay if canvas is not visible yet (v-show issue)
    setTimeout(() => {
      initCanvas();
    }, 100);
    return;
  }
  
  console.log('Initializing canvas:', rect.width, 'x', rect.height);
  
  canvas.value.width = rect.width * dpr;
  canvas.value.height = rect.height * dpr;
  
  ctx.value = canvas.value.getContext('2d');
  if (!ctx.value) {
    console.log('Canvas context not available, canvas may be hidden. Retrying...');
    // Retry after a short delay - canvas might be hidden with v-show
    setTimeout(() => {
      initCanvas();
    }, 100);
    return;
  }
  
  ctx.value.scale(dpr, dpr);
  
  lightsStore.setCanvasSize(rect.width, rect.height);
  
  // Ensure all lights have positions
  ensureLightsHavePositions();
  
  drawCanvas();
};

const drawCanvas = () => {
  if (viewMode.value === '3d') return;
  if (!canvas.value || !ctx.value) {
    console.log('Canvas not ready:', { canvas: !!canvas.value, ctx: !!ctx.value });
    return;
  }
  
  const rect = canvas.value.getBoundingClientRect();
  console.log('Drawing canvas:', rect.width, 'x', rect.height, 'Lights:', lightsStore.lights.length);
  
  // Clear canvas
  ctx.value.clearRect(0, 0, rect.width, rect.height);
  
  // Draw grid
  ctx.value.strokeStyle = 'rgba(255, 255, 255, 0.05)';
  ctx.value.lineWidth = 1;
  for (let x = 0; x < rect.width; x += 50) {
    ctx.value.beginPath();
    ctx.value.moveTo(x, 0);
    ctx.value.lineTo(x, rect.height);
    ctx.value.stroke();
  }
  for (let y = 0; y < rect.height; y += 50) {
    ctx.value.beginPath();
    ctx.value.moveTo(0, y);
    ctx.value.lineTo(rect.width, y);
    ctx.value.stroke();
  }
  
  // Draw lights. Labels are collected and laid out afterwards so lights placed close together never overprint their names.
  const labelBlocks: LabelBlock[] = [];
  lightsStore.lights.forEach(light => {
    // Skip lights without valid positions
    if (!light.position || 
        typeof light.position.x !== 'number' || 
        typeof light.position.y !== 'number' ||
        isNaN(light.position.x) || 
        isNaN(light.position.y)) {
      console.warn('Skipping light without valid position:', light.name, light.position);
      return;
    }
    
    console.log('Drawing light:', light.name, 'at', light.position);
    const isSelected = lightsStore.selectedLightId === light.id;
    const color = getLightColor(light.type);
    const isStrip = isStripType(light.type);
    const size = isSelected ? 25 : 20;
    ctx.value!.globalAlpha = isInShow(light) ? 1 : 0.35; // a light that is not in the show is drawn dimmed
    
    if (isStrip) {
      // Draw rectangle for LED strips
      const width = size * 2;
      const height = size;
      ctx.value!.fillStyle = color;
      ctx.value!.fillRect(
        light.position.x - width / 2,
        light.position.y - height / 2,
        width,
        height
      );
      
      // Add segment indicators if applicable
      if (light.hasSegments && light.segmentCount) {
        ctx.value!.strokeStyle = 'rgba(255, 255, 255, 0.3)';
        ctx.value!.lineWidth = 1;
        const segmentWidth = width / Math.min(light.segmentCount, 10); // Show max 10 segments
        for (let i = 1; i < Math.min(light.segmentCount, 10); i++) {
          const x = light.position.x - width / 2 + (i * segmentWidth);
          ctx.value!.beginPath();
          ctx.value!.moveTo(x, light.position.y - height / 2);
          ctx.value!.lineTo(x, light.position.y + height / 2);
          ctx.value!.stroke();
        }
      }
    } else {
      // Draw circle for bulbs
      ctx.value!.beginPath();
      ctx.value!.arc(light.position.x, light.position.y, size, 0, Math.PI * 2);
      ctx.value!.fillStyle = color;
      ctx.value!.fill();
    }
    
    if (isSelected) {
      ctx.value!.strokeStyle = '#ffffff';
      ctx.value!.lineWidth = 3;
      if (isStrip) {
        const width = size * 2;
        const height = size;
        ctx.value!.strokeRect(
          light.position.x - width / 2,
          light.position.y - height / 2,
          width,
          height
        );
      } else {
        ctx.value!.beginPath();
        ctx.value!.arc(light.position.x, light.position.y, size, 0, Math.PI * 2);
        ctx.value!.stroke();
      }
    }
    
    // Label: the name, a type badge for strips and a "NOT IN SHOW" tag (drawn after layout)
    const lines: LabelLine[] = [{ text: light.name, font: '12px sans-serif', color: '#ffffff', alpha: isInShow(light) ? 1 : 0.35 }];
    if (isStrip) lines.push({ text: 'STRIP', font: '10px sans-serif', color: 'rgba(240, 147, 251, 0.8)', alpha: isInShow(light) ? 1 : 0.35 });
    if (!isInShow(light)) lines.push({ text: notInShowLabel().toUpperCase(), font: 'bold 10px sans-serif', color: '#f59e0b' });
    labelBlocks.push({ id: light.id, x: light.position.x, y: light.position.y + (isStrip ? size + 25 : 40), lines });
    ctx.value!.globalAlpha = 1;
  });
  drawLabelBlocks(ctx.value!, layoutLabelBlocks(labelBlocks, (text, font) => { ctx.value!.font = font; return ctx.value!.measureText(text).width; }, { lineHeight: 15 }), 15);
};

const getCanvasCoordinates = (event: MouseEvent): { x: number; y: number } => {
  if (!canvas.value) return { x: 0, y: 0 };
  const rect = canvas.value.getBoundingClientRect();
  return {
    x: event.clientX - rect.left,
    y: event.clientY - rect.top
  };
};

const findLightAtPosition = (x: number, y: number): string | null => {
  for (const light of lightsStore.lights) {
    const dx = light.position.x - x;
    const dy = light.position.y - y;
    const distance = Math.sqrt(dx * dx + dy * dy);
    if (distance <= 25) {
      return light.id;
    }
  }
  return null;
};

const handleMouseDown = (event: MouseEvent) => {
  const pos = getCanvasCoordinates(event);
  const lightId = findLightAtPosition(pos.x, pos.y);
  
  if (lightId) {
    lightsStore.selectLight(lightId);
    draggingLightId.value = lightId;
    const light = lightsStore.getLightById(lightId);
    if (light) {
      dragOffset.value = {
        x: pos.x - light.position.x,
        y: pos.y - light.position.y
      };
    }
  } else {
    lightsStore.selectLight(null);
  }
};

const handleMouseMove = (event: MouseEvent) => {
  if (draggingLightId.value) {
    const pos = getCanvasCoordinates(event);
    lightsStore.moveLightToPosition(
      draggingLightId.value,
      pos.x - dragOffset.value.x,
      pos.y - dragOffset.value.y
    );
  }
};

const handleMouseUp = () => {
  draggingLightId.value = null;
};

const addLight = () => {
  if (!canAddLight.value) return;
  
  // Ensure canvas is initialized
  if (lightsStore.canvasSize.width === 0 || lightsStore.canvasSize.height === 0) {
    initCanvas();
  }
  
  const centerX = lightsStore.canvasSize.width / 2;
  const centerY = lightsStore.canvasSize.height / 2;
  
  const placement = placement3dFormToLightFields(newLight.value.placement);
  const position = placement.position3d ? projectTo2d(placement.position3d) : { x: centerX, y: centerY };

  lightsStore.addLight({
    name: newLight.value.name,
    entityId: newLight.value.entityId,
    type: newLight.value.type,
    position,
    ...placement,
    hasSegments: newLight.value.hasSegments,
    segmentCount: newLight.value.hasSegments ? newLight.value.segmentCount : undefined,
    segmentDirection: newLight.value.hasSegments ? newLight.value.segmentDirection : undefined,
    transportType: newLight.value.transportType || undefined,
    musicModeEntityId: isGoveeType(newLight.value.type) && newLight.value.musicModeEntityId.trim()
      ? newLight.value.musicModeEntityId.trim()
      : undefined
  });
  
  // Reset form
  newLight.value.name = '';
  newLight.value.entityId = '';
  newLight.value.hasSegments = false;
  newLight.value.segmentCount = 60;
  newLight.value.segmentDirection = 'left-to-right';
  newLight.value.transportType = '';
  newLight.value.musicModeEntityId = '';
  newLight.value.placement = emptyPlacement3dForm();

  lightsStore.applyDefault3dPlacements();
  
  // Force a redraw
  drawCanvas();
};

const deleteLight = (id: string) => {
  if (confirm('Are you sure you want to delete this light?')) {
    lightsStore.deleteLight(id);
  }
};

const clearSavedConfiguration = () => {
  if (confirm('Are you sure you want to clear all saved lights? This will remove them from localStorage and cannot be undone.')) {
    lightsStore.clearStorage();
    lightsStore.clearAll();
    drawCanvas();
  }
};

const parseAndShowConfig = () => {
  if (!importText.value.trim()) return;
  
  let entityIds: string[] = [];
  
  // Try to parse as JSON first (Home Assistant format)
  try {
    const jsonData = JSON.parse(importText.value);
    
    // Check if it's the HA flow format
    if (jsonData.data_schema && Array.isArray(jsonData.data_schema)) {
      const entitiesField = jsonData.data_schema.find((field: any) => field.name === 'entities');
      if (entitiesField && entitiesField.description && entitiesField.description.suggested_value) {
        entityIds = entitiesField.description.suggested_value;
        console.log('Parsed HA JSON format:', entityIds);
      }
    }
    // Check if it's just an array of entity IDs
    else if (Array.isArray(jsonData)) {
      entityIds = jsonData;
    }
  } catch (e) {
    // Not JSON, treat as line-separated list
    entityIds = importText.value.split('\n')
      .map(line => line.trim())
      .filter(line => line && (line.startsWith('light.') || line.startsWith('switch.')));
  }
  
  if (entityIds.length === 0) {
    alert('No valid entity IDs found. Please paste entity IDs (one per line) or Home Assistant JSON data.');
    return;
  }
  
  // Parse entity IDs and prepare for configuration
  pendingLights.value = [];
  
  entityIds.forEach((entityId) => {
    if (!entityId || typeof entityId !== 'string') return;
    
    entityId = entityId.trim();
    
    // Skip if not a light or switch
    if (!entityId.startsWith('light.') && !entityId.startsWith('switch.')) return;
    
    // Parse entity ID to determine type and name
    const parts = entityId.split('.');
    if (parts.length !== 2) return;
    
    const domain = parts[0];
    const objectId = parts[1];
    
    // Determine light type based on entity ID (as defaults)
    let lightType = LightType.LifxBulb; // default
    let hasSegments = false;
    let segmentCount: number | undefined = undefined;
    
    // H6xxx models are RGB bulbs
    if (entityId.toLowerCase().includes('h6')) {
      lightType = LightType.GoveeBulb;
    }
    // Strips - all Govee strips are RGB with segments
    else if (entityId.toLowerCase().includes('strip')) {
      lightType = LightType.GoveeStrip;
      hasSegments = true;
      segmentCount = 60;
    }
    // Other govee devices
    else if (entityId.toLowerCase().includes('govee')) {
      lightType = LightType.GoveeBulb;
    }
    // Geeni sockets
    else if (domain === 'switch' && entityId.toLowerCase().includes('geeni')) {
      lightType = LightType.GeenioSocket;
    }
    // Other switches
    else if (domain === 'switch') {
      lightType = LightType.GeenioSocket;
    }
    
    // Create friendly name from object_id
    let name = objectId
      .replace(/_light$/, '') // Remove trailing _light
      .replace(/_socket_/g, ' Socket ') // Better formatting for sockets
      .split('_')
      .map(word => word.charAt(0).toUpperCase() + word.slice(1))
      .join(' ');
    
    pendingLights.value.push({
      entityId: entityId,
      name: name,
      type: lightType,
      hasSegments: hasSegments,
      segmentCount: segmentCount,
      segmentDirection: hasSegments ? 'left-to-right' : undefined
    });
  });
  
  if (pendingLights.value.length > 0) {
    showImportConfigDialog.value = true;
  }
};

const onLightTypeChange = (light: typeof pendingLights.value[0]) => {
  // Auto-configure segments for strip types
  if (light.type === LightType.GoveeStrip || light.type === LightType.GoveeStripWhite) {
    if (!light.hasSegments) {
      light.hasSegments = true;
      if (!light.segmentCount) {
        light.segmentCount = 60;
      }
    }
  } else {
    light.hasSegments = false;
    light.segmentCount = undefined;
  }
};

const confirmImport = () => {
  if (pendingLights.value.length === 0) return;
  
  // Ensure canvas is initialized
  if (lightsStore.canvasSize.width === 0 || lightsStore.canvasSize.height === 0) {
    initCanvas();
  }
  
  // Position lights in a grid pattern
  const gridCols = 4;
  const spacing = 120;
  const offsetX = 150;
  const offsetY = 100;
  
  pendingLights.value.forEach((light, index) => {
    const col = index % gridCols;
    const row = Math.floor(index / gridCols);
    
    lightsStore.addLight({
      name: light.name,
      entityId: light.entityId,
      type: light.type,
      position: {
        x: offsetX + (col * spacing),
        y: offsetY + (row * spacing)
      },
      hasSegments: light.hasSegments,
      segmentCount: light.hasSegments ? light.segmentCount : undefined,
      segmentDirection: light.hasSegments ? (light.segmentDirection || 'left-to-right') : undefined,
      supportedEffects: light.supportedEffects,
      supportedMusicModes: light.supportedMusicModes,
      musicModeEntityId: light.musicModeEntityId,
      transportType: light.transportType
    });
  });
  lightsStore.applyDefault3dPlacements();
  
  const importedCount = pendingLights.value.length;
  
  // Clear and close
  selectedEntityIds.clear();
  importText.value = '';
  showImportDialog.value = false;
  showImportConfigDialog.value = false;
  pendingLights.value = [];
  
  // Force redraw
  drawCanvas();
  
  alert(`Successfully imported ${importedCount} light${importedCount !== 1 ? 's' : ''}!`);
};

const openEditDialog = (lightId: string) => {
  const light = lightsStore.getLightById(lightId);
  if (!light) return;
  
  editingLightId.value = lightId;
  editLight.value = {
    name: light.name,
    entityId: light.entityId,
    type: light.type,
    hasSegments: light.hasSegments || false,
    segmentCount: light.segmentCount || 60,
    segmentDirection: light.segmentDirection || 'left-to-right',
    transportType: light.transportType || '',
    musicModeEntityId: light.musicModeEntityId || '',
    sceneEntityId: light.sceneEntityId || '',
    inShow: isInShow(light),
    pulseBand: light.pulseBand ?? '',
    placement: placement3dFormFromLight(light)
  };
  sceneStatus.value = '';
  // Read-only: fetch the entity list once so the Scene entity picker has choices (a strip only).
  if (light.type === LightType.GoveeStrip && sceneEntities.value.length === 0 && !sceneLoading.value) void loadSceneEntities();
};

const onEditLightTypeChange = () => {
  // Auto-configure segments for strip types
  if (editLight.value.type === LightType.GoveeStrip || editLight.value.type === LightType.GoveeStripWhite) {
    if (!editLight.value.hasSegments) {
      editLight.value.hasSegments = true;
      if (!editLight.value.segmentCount) {
        editLight.value.segmentCount = 60;
      }
    }
  } else {
    editLight.value.hasSegments = false;
    editLight.value.segmentCount = undefined;
  }
};

/** The scene entity fields to save: a valid pick on a strip, with its scene list read from Home Assistant (kept when unchanged). */
const sceneEntityUpdate = (existing: Light | undefined): Pick<Light, 'sceneEntityId' | 'sceneEffects'> => {
  const picked = editLight.value.type === LightType.GoveeStrip ? editLight.value.sceneEntityId.trim() : '';
  if (!isSceneEntityId(picked) || picked === editLight.value.entityId) return { sceneEntityId: undefined, sceneEffects: undefined };
  const fromHa = sceneEntities.value.find(entity => entity.entity_id === picked);
  const list = fromHa ? cleanSceneNames(fromHa.effect_list) : picked === existing?.sceneEntityId ? existing?.sceneEffects : undefined;
  return { sceneEntityId: picked, sceneEffects: list && list.length > 0 ? list : undefined };
};

const saveEditLight = () => {
  if (!editingLightId.value) return;
  
  const current = lightsStore.getLightById(editingLightId.value);
  lightsStore.updateLight(editingLightId.value, {
    name: editLight.value.name,
    // a light that never had the switch stays without the field unless it is switched out of the show
    inShow: editLight.value.inShow && current?.inShow === undefined ? undefined : editLight.value.inShow,
    pulseBand: editLight.value.pulseBand || undefined,
    type: editLight.value.type,
    hasSegments: editLight.value.hasSegments,
    segmentCount: editLight.value.hasSegments ? editLight.value.segmentCount : undefined,
    segmentDirection: editLight.value.hasSegments ? editLight.value.segmentDirection : undefined,
    transportType: editLight.value.transportType || undefined,
    musicModeEntityId: isGoveeType(editLight.value.type) && editLight.value.musicModeEntityId.trim()
      ? editLight.value.musicModeEntityId.trim()
      : undefined,
    ...sceneEntityUpdate(lightsStore.getLightById(editingLightId.value)),
    ...placement3dFormToLightFields(editLight.value.placement, lightsStore.getLightById(editingLightId.value))
  });
  lightsStore.applyDefault3dPlacements();
  
  editingLightId.value = null;
  drawCanvas();
};

const syncCapabilitiesFromHA = async () => {
  const haConfig = homeAssistantService.loadConfigFromStorage();
  if (!haConfig || !haConfig.url || !haConfig.token) {
    syncStatus.value = {
      kind: 'info',
      message: 'Home Assistant connection is not configured yet (no saved URL and access token). Connect to Home Assistant first, then sync again. Built-in Govee scenes and music modes are still available offline.'
    };
    return;
  }

  syncingCapabilities.value = true;
  syncStatus.value = null;
  try {
    if (!homeAssistantService.isInitialized()) {
      homeAssistantService.initialize(haConfig);
    }
    const capabilities = await homeAssistantService.discoverEntityCapabilities();
    const updated = lightsStore.applyCapabilities(
      capabilities.map(cap => ({
        entityId: cap.entity_id,
        supportedEffects: cap.effect_list,
        musicModeEntityId: cap.music_mode_entity_id,
        // Keep previously synced or manually chosen modes when HA reports none
        supportedMusicModes: cap.music_mode_options.length > 0 ? cap.music_mode_options : undefined
      }))
    );
    const missing = lightsStore.lights.length - updated;
    syncStatus.value = {
      kind: updated > 0 ? 'success' : 'info',
      message: updated > 0
        ? `Synced effects and scenes for ${updated} light${updated !== 1 ? 's' : ''}${missing > 0 ? ` (${missing} not found in HA)` : ''}.`
        : 'No matching entity IDs were found in Home Assistant.'
    };
  } catch (error: any) {
    syncStatus.value = {
      kind: 'error',
      message: `Sync failed: ${error?.message || 'Unknown error'}`
    };
  } finally {
    syncingCapabilities.value = false;
  }
};

let visibilityObserver: IntersectionObserver | null = null;

onMounted(() => {
  // Load lights from localStorage
  lightsStore.loadFromStorage();
  lightsStore.applyDefault3dPlacements();
  
  // Use IntersectionObserver to detect when component becomes visible
  // This handles the case where v-show hides the component initially
  visibilityObserver = new IntersectionObserver((entries) => {
    entries.forEach(entry => {
      if (entry.isIntersecting && canvas.value && !ctx.value) {
        // Component is now visible and canvas needs initialization
        console.log('Canvas component became visible, initializing...');
        setTimeout(() => {
          initCanvas();
        }, 50);
      }
    });
  }, {
    threshold: 0.1 // Trigger when at least 10% visible
  });
  
  // Observe the canvas wrapper
  nextTick(() => {
    const canvasWrapper = canvas.value?.parentElement;
    if (canvasWrapper && visibilityObserver) {
      visibilityObserver.observe(canvasWrapper);
    }
    
    // Also try immediate initialization
    let attempts = 0;
    const tryInit = () => {
      attempts++;
      if (canvas.value) {
        const rect = canvas.value.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          initCanvas();
        } else if (attempts < 10) {
          // Retry up to 10 times (1 second total)
          setTimeout(tryInit, 100);
        }
      } else if (attempts < 10) {
        setTimeout(tryInit, 100);
      }
    };
    
    setTimeout(tryInit, 100);
  });
  
  window.addEventListener('resize', initCanvas);
});

// Ensure all lights have valid positions
const ensureLightsHavePositions = () => {
  const canvasWidth = lightsStore.canvasSize.width || 800;
  const canvasHeight = lightsStore.canvasSize.height || 600;
  
  let needsUpdate = false;
  lightsStore.lights.forEach((light, index) => {
    // Check if light is missing position or has invalid position
    if (!light.position || 
        typeof light.position.x !== 'number' || 
        typeof light.position.y !== 'number' ||
        isNaN(light.position.x) || 
        isNaN(light.position.y)) {
      // Assign default position in a grid pattern
      const cols = Math.ceil(Math.sqrt(lightsStore.lights.length));
      const spacing = Math.min(canvasWidth / (cols + 1), canvasHeight / (cols + 1));
      const col = index % cols;
      const row = Math.floor(index / cols);
      const x = spacing * (col + 1);
      const y = spacing * (row + 1);
      
      console.log(`Assigning default position to light ${light.name}:`, x, y);
      lightsStore.updateLight(light.id, {
        position: { x, y }
      });
      needsUpdate = true;
    }
  });
  
  if (needsUpdate) {
    console.log('Updated positions for lights without valid positions');
  }
};

// Watch for lights array changes to ensure we redraw when lights are loaded
watch(() => lightsStore.lights.length, (newLength, oldLength) => {
  if (newLength !== oldLength) {
    lightsStore.applyDefault3dPlacements();
  }
  // If lights were just loaded (went from 0 to >0), ensure positions and redraw
  if (newLength > 0 && oldLength === 0) {
    nextTick(() => {
      // Ensure canvas is initialized
      if (lightsStore.canvasSize.width === 0 || lightsStore.canvasSize.height === 0) {
        initCanvas();
      } else {
        ensureLightsHavePositions();
        drawCanvas();
      }
    });
  }
}, { immediate: true });

onUnmounted(() => {
  if (visibilityObserver) {
    visibilityObserver.disconnect();
    visibilityObserver = null;
  }
  window.removeEventListener('resize', initCanvas);
});

// Watch for changes to redraw
watch(() => lightsStore.lights, drawCanvas, { deep: true });
watch(() => lightsStore.selectedLightId, drawCanvas);

defineExpose({
  showHouse3d: () => {
    viewMode.value = '3d';
  }
});
</script>

<style scoped>
.light-canvas-container {
  max-width: 1200px;
  margin: 0 auto;
}

h2 {
  margin-bottom: 12px;
  font-size: 24px;
}

.description {
  color: #a0a0a0;
  margin-bottom: 24px;
  line-height: 1.6;
}

.canvas-section {
  display: grid;
  grid-template-columns: 1fr 350px;
  gap: 20px;
}

/* A grid item's automatic minimum is its min-content width; without this the controls panel's widest row pushed the
   single phone column about 50 px past the screen (horizontal page scroll at 390 px). */
.canvas-section > * {
  min-width: 0;
}

.canvas-column {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.view-toggle {
  display: flex;
  gap: 8px;
  padding: 4px;
  background: rgba(255, 255, 255, 0.04);
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 10px;
}

.view-toggle button {
  flex: 1;
  background: transparent;
  color: #a0a0a0;
  padding: 10px 12px;
  font-size: 14px;
}

.view-toggle button:hover {
  transform: none;
  box-shadow: none;
  color: #e8e8e8;
}

.view-toggle button.active {
  background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
  color: #fff;
  box-shadow: 0 2px 10px rgba(102, 126, 234, 0.4);
}

.house-3d-wrapper {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.view-help {
  font-size: 12px;
  color: #a0a0a0;
  line-height: 1.5;
}

.selected-placement {
  background: rgba(255, 255, 255, 0.03);
  border: 1px solid rgba(102, 126, 234, 0.35);
  border-radius: 8px;
  padding: 12px 14px;
}

.selected-placement-header {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 8px;
  margin-bottom: 10px;
}

.selected-entity {
  color: #a0a0a0;
  font-family: 'Courier New', monospace;
  font-size: 11px;
}

.sync-buttons {
  display: flex;
  gap: 8px;
}

.sync-buttons .sync-button {
  flex: 1;
  width: auto;
}

.ha-button {
  white-space: nowrap;
}

.canvas-wrapper {
  background: rgba(0, 0, 0, 0.3);
  border-radius: 12px;
  overflow: hidden;
  min-height: 600px;
  display: flex;
  align-items: center;
  justify-content: center;
}

.light-canvas {
  width: 100%;
  height: 600px;
  cursor: crosshair;
}

.controls-panel {
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.add-light-section,
.lights-list {
  background: rgba(255, 255, 255, 0.03);
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 8px;
  padding: 16px;
}

h3 {
  font-size: 16px;
  margin-bottom: 16px;
  color: #e8e8e8;
}

.lights-list-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 12px;
}

.lights-list-header h3 {
  margin: 0;
  margin-bottom: 0;
}

.add-light-section button {
  width: 100%;
  margin-top: 8px;
}

.import-section {
  margin-bottom: 16px;
}

.import-dialog {
  margin-top: 12px;
  padding: 12px;
  background: rgba(0, 0, 0, 0.3);
  border-radius: 6px;
  border: 1px solid rgba(102, 126, 234, 0.3);
}

.import-help {
  font-size: 12px;
  color: #a0a0a0;
  margin-bottom: 8px;
  line-height: 1.4;
}

.import-note {
  font-size: 11px;
  color: #667eea;
  margin-top: 8px;
  font-style: italic;
}

.browse-error {
  color: #ff8a80;
}

.browse-filter {
  width: 100%;
  margin: 8px 0;
}

.usage-badge {
  flex: none;
  margin-left: auto;
  padding: 2px 8px;
  border-radius: 10px;
  font-size: 11px;
  white-space: nowrap;
  color: #fde68a;
  background: rgba(245, 158, 11, 0.16);
  border: 1px solid rgba(245, 158, 11, 0.35);
}

.browse-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
  flex-wrap: wrap;
}

.browse-list {
  max-height: 260px;
  overflow-y: auto;
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 6px;
  margin-bottom: 8px;
}

.browse-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 6px 8px;
  cursor: pointer;
  border-bottom: 1px solid rgba(255, 255, 255, 0.05);
}

.browse-row.added {
  opacity: 0.45;
  cursor: default;
}

.browse-text {
  overflow-wrap: anywhere;
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.browse-text small {
  color: #a0a0a0;
  font-size: 11px;
  overflow-wrap: anywhere;
}

.import-textarea {
  width: 100%;
  min-height: 140px;
  font-family: 'Courier New', monospace;
  font-size: 11px;
  resize: vertical;
  margin-bottom: 8px;
}

.divider {
  text-align: center;
  color: #a0a0a0;
  font-size: 12px;
  margin: 16px 0;
  position: relative;
}

.divider::before,
.divider::after {
  content: '';
  position: absolute;
  top: 50%;
  width: 35%;
  height: 1px;
  background: rgba(255, 255, 255, 0.1);
}

.divider::before {
  left: 0;
}

.divider::after {
  right: 0;
}

.lights-list {
  flex: 1;
  overflow-y: auto;
  max-height: 400px;
}

.empty-state {
  color: #a0a0a0;
  font-size: 13px;
  text-align: center;
  padding: 20px;
}

.light-items {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.light-item {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px;
  background: rgba(255, 255, 255, 0.02);
  border: 1px solid rgba(255, 255, 255, 0.05);
  border-radius: 6px;
  cursor: pointer;
  transition: all 0.2s ease;
}

.light-item:hover {
  background: rgba(255, 255, 255, 0.05);
  border-color: rgba(255, 255, 255, 0.1);
}

.light-item.selected {
  background: rgba(102, 126, 234, 0.1);
  border-color: #667eea;
}

.light-item.not-in-show {
  border-style: dashed;
  border-color: rgba(245, 158, 11, 0.55);
}

.light-item.not-in-show .light-icon,
.light-item.not-in-show .light-name,
.light-item.not-in-show .light-entity {
  opacity: 0.55;
}

.not-in-show-badge {
  display: inline-block;
  background: rgba(245, 158, 11, 0.2);
  color: #f59e0b;
  font-size: 10px;
  padding: 2px 6px;
  border-radius: 10px;
  font-weight: bold;
  letter-spacing: 0.03em;
  white-space: nowrap;
}

.in-show-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  margin-top: 4px;
}

.in-show-switch {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  white-space: nowrap;
  cursor: pointer;
  color: #b8c0e0;
}

.in-show-switch.off {
  color: #f59e0b;
  font-weight: 600;
}

.not-in-show-note {
  margin: 0 0 12px;
  padding: 8px 12px;
  border: 1px solid rgba(245, 158, 11, 0.5);
  background: rgba(245, 158, 11, 0.08);
  border-radius: 6px;
  font-size: 13px;
  line-height: 1.4;
}

.not-in-show-help {
  color: #f59e0b;
}

.light-icon {
  font-size: 24px;
}

.light-info {
  flex: 1;
  min-width: 0;
}

.light-name {
  font-weight: 500;
  color: #e8e8e8;
  font-size: 14px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.light-entity {
  color: #a0a0a0;
  font-size: 11px;
  font-family: 'Courier New', monospace;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.light-item button {
  padding: 4px 10px;
  font-size: 18px;
  min-width: 32px;
}

.segment-count {
  margin-top: 8px;
  padding: 12px;
  background: rgba(102, 126, 234, 0.1);
  border: 1px solid rgba(102, 126, 234, 0.3);
  border-radius: 6px;
}

.segment-count label {
  margin-bottom: 8px;
}

.segment-count input {
  width: 100%;
}

.segment-count small {
  display: block;
  color: #a0a0a0;
  font-size: 11px;
  margin-top: 6px;
}

.segment-badge {
  display: inline-block;
  background: rgba(102, 126, 234, 0.2);
  color: #667eea;
  font-size: 10px;
  padding: 2px 6px;
  border-radius: 10px;
  margin-left: 6px;
  font-weight: bold;
}

.strip-badge {
  display: inline-block;
  background: rgba(240, 147, 251, 0.2);
  color: #f093fb;
  font-size: 10px;
  padding: 2px 6px;
  border-radius: 10px;
  margin-left: 6px;
  font-weight: bold;
}

.strip-icon {
  filter: drop-shadow(0 0 4px rgba(240, 147, 251, 0.5));
}

/* Modal Styles */
.modal-overlay {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background: rgba(0, 0, 0, 0.7);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 1000;
  padding: 20px;
}

.modal-content {
  background: #1a1a1a;
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 12px;
  max-width: 600px;
  width: 100%;
  max-height: 90vh;
  display: flex;
  flex-direction: column;
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.5);
}

.import-config-modal {
  max-width: 800px;
  max-height: 85vh;
}

.edit-light-modal {
  max-width: 500px;
}

.modal-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 20px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.1);
}

.modal-header h3 {
  margin: 0;
  font-size: 20px;
  color: #e8e8e8;
}

.modal-close {
  background: none;
  border: none;
  color: #a0a0a0;
  font-size: 28px;
  cursor: pointer;
  padding: 0;
  width: 32px;
  height: 32px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 4px;
  transition: all 0.2s ease;
}

.modal-close:hover {
  background: rgba(255, 255, 255, 0.1);
  color: #ffffff;
}

.modal-body {
  padding: 20px;
  overflow-y: auto;
  flex: 1;
}

.config-help {
  color: #a0a0a0;
  font-size: 13px;
  margin-bottom: 20px;
  line-height: 1.5;
}

.config-lights-list {
  display: flex;
  flex-direction: column;
  gap: 16px;
  max-height: 50vh;
  overflow-y: auto;
  padding-right: 8px;
}

.config-light-item {
  background: rgba(255, 255, 255, 0.03);
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 8px;
  padding: 16px;
}

.config-light-header {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 12px;
}

.config-light-icon {
  font-size: 24px;
}

.config-light-info {
  flex: 1;
  min-width: 0;
}

.config-light-name {
  width: 100%;
  padding: 8px;
  background: rgba(0, 0, 0, 0.3);
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 4px;
  color: #e8e8e8;
  font-size: 14px;
  margin-bottom: 4px;
}

.config-light-name:focus {
  outline: none;
  border-color: #667eea;
}

.config-light-entity {
  color: #a0a0a0;
  font-size: 11px;
  font-family: 'Courier New', monospace;
}

.config-light-fields {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.modal-footer {
  display: flex;
  justify-content: flex-end;
  gap: 12px;
  padding: 20px;
  border-top: 1px solid rgba(255, 255, 255, 0.1);
}

.modal-footer button {
  min-width: 100px;
}

.form-group input[readonly] {
  background: rgba(0, 0, 0, 0.2);
  cursor: not-allowed;
  opacity: 0.7;
}

.form-group small {
  display: block;
  color: #a0a0a0;
  font-size: 11px;
  margin-top: 4px;
}

/* Fix dropdown styling in modals for better readability */
.modal-content select {
  background: rgba(0, 0, 0, 0.3) !important;
  border: 1px solid rgba(255, 255, 255, 0.1) !important;
  color: #e8e8e8 !important;
  padding: 8px 12px !important;
  border-radius: 4px !important;
  font-size: 14px !important;
}

.modal-content select:focus {
  outline: none !important;
  border-color: #667eea !important;
  background: rgba(0, 0, 0, 0.4) !important;
}

.modal-content select option {
  background: #1a1a1a !important;
  color: #e8e8e8 !important;
  padding: 8px !important;
}

button.small {
  padding: 6px 12px;
  font-size: 12px;
}

.sync-section {
  margin-bottom: 12px;
}

.sync-button {
  width: 100%;
}

.sync-status {
  margin-top: 8px;
  padding: 8px 10px;
  border-radius: 4px;
  font-size: 12px;
  line-height: 1.4;
}

.sync-status.success {
  background: rgba(46, 204, 113, 0.1);
  border: 1px solid rgba(46, 204, 113, 0.3);
  color: #2ecc71;
}

.sync-status.error {
  background: rgba(231, 76, 60, 0.1);
  border: 1px solid rgba(231, 76, 60, 0.3);
  color: #e74c3c;
}

.sync-status.info {
  background: rgba(102, 126, 234, 0.1);
  border: 1px solid rgba(102, 126, 234, 0.3);
  color: #a8b4f0;
}

@media (max-width: 900px) {
  .canvas-section {
    grid-template-columns: 1fr;
  }
}
</style>

