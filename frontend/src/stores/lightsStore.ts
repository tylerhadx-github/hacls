import { defineStore } from 'pinia';
import { LightType, type Light, type LightGroup, type TransportType } from '../types/models';
import { isMusicModeSelectId } from '../services/yamlGenerator';
import { cleanSceneNames, sanitizeSceneFields } from '../services/stripScenes';
import { sanitizeInShow } from '../services/lightsInShow';
import { sanitizeLightPulseBand } from '../services/pulseBandRouting';
import {
  CUSTOM_ANCHOR_ID,
  HIDDEN_ANCHOR_ID,
  buildPlacementForAnchor,
  defaultAlsoAnchorIds,
  isKnownAnchorId,
  isLegacyAnchorPosition,
  isLegacyStripPoints,
  resolveLightPlacements,
  type Vec3
} from '../services/houseAnchors3d';

export interface LightCapabilityUpdate {
  entityId: string;
  transportType?: TransportType;
  supportedEffects?: string[];
  supportedMusicModes?: string[];
  musicModeEntityId?: string;
}

interface LightsState {
  lights: Light[];
  groups: LightGroup[];
  selectedLightId: string | null;
  canvasSize: { width: number; height: number };
  /** In-memory copy of the lights removed by Start Over; never written to storage. */
  clearedBackup: { lights: Light[]; groups: LightGroup[] } | null;
}

interface StoredLightsData {
  lights: Light[];
  canvasSize: { width: number; height: number };
  version: number;
}

const STORAGE_KEY = 'audioanalyzer_lights';
const STORAGE_BACKUP_KEY = 'audioanalyzer_lights_backup';
// New Light fields are optional, so version 1 data loads unchanged.
const STORAGE_VERSION = 1;

const isStoredLight = (value: unknown): value is Light => {
  if (!value || typeof value !== 'object') return false;
  const light = value as Partial<Light>;
  return typeof light.id === 'string' &&
    typeof light.entityId === 'string' &&
    typeof light.type === 'string';
};

/** A light from storage, a show file or an edit: the scene entity fields and `inShow` (a boolean or absent) are validated, everything else is kept. */
const cleanLight = (light: Light): Light => sanitizeLightPulseBand(sanitizeInShow(sanitizeSceneFields(light)));

export const useLightsStore = defineStore('lights', {
  state: (): LightsState => ({
    lights: [],
    groups: [],
    selectedLightId: null,
    canvasSize: { width: 800, height: 600 },
    clearedBackup: null
  }),

  getters: {
    restorableLightCount: (state) => state.clearedBackup?.lights.length ?? 0,

    selectedLight: (state) => {
      if (!state.selectedLightId) return null;
      return state.lights.find(l => l.id === state.selectedLightId) ?? null;
    },

    getLightById: (state) => (id: string) => {
      return state.lights.find(l => l.id === id);
    },

    getGroupById: (state) => (id: string) => {
      return state.groups.find(g => g.id === id);
    },

    lightsInGroup: (state) => (groupId: string) => {
      return state.lights.filter(l => l.groupId === groupId);
    }
  },

  actions: {
    loadFromStorage() {
      this.clearedBackup = null; // a restore is only valid straight after Start Over
      try {
        const stored = localStorage.getItem(STORAGE_KEY);
        if (!stored) return;

        const data: StoredLightsData = JSON.parse(stored);
        
        if (data.version && data.version !== STORAGE_VERSION) {
          // Keep the user's lights; back up the raw data before any future save rewrites it.
          console.warn(`Storage version mismatch. Expected ${STORAGE_VERSION}, got ${data.version}. Loading compatible fields.`);
          localStorage.setItem(STORAGE_BACKUP_KEY, stored);
        }

        // Restore lights
        if (Array.isArray(data.lights)) {
          this.lights = data.lights.filter(isStoredLight).map(cleanLight);
        }

        // Restore canvas size
        if (data.canvasSize && typeof data.canvasSize.width === 'number' && typeof data.canvasSize.height === 'number') {
          this.canvasSize = data.canvasSize;
        }
      } catch (error) {
        console.error('Failed to load lights from localStorage:', error);
        // Keep a copy of the unreadable data, then clear it
        try {
          const raw = localStorage.getItem(STORAGE_KEY);
          if (raw) localStorage.setItem(STORAGE_BACKUP_KEY, raw);
        } catch {
          // ignore backup failure
        }
        this.clearStorage();
      }
    },

    saveToStorage() {
      try {
        const data: StoredLightsData = {
          lights: this.lights,
          canvasSize: this.canvasSize,
          version: STORAGE_VERSION
        };
        localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
      } catch (error) {
        console.error('Failed to save lights to localStorage:', error);
        // localStorage might be full or disabled - gracefully degrade
      }
    },

    clearStorage() {
      try {
        localStorage.removeItem(STORAGE_KEY);
      } catch (error) {
        console.error('Failed to clear localStorage:', error);
      }
    },

    addLight(light: Omit<Light, 'id'>) {
      this.clearedBackup = null;
      const newLight: Light = cleanLight({
        ...light,
        id: `light_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`
      });
      this.lights.push(newLight);
      this.saveToStorage();
      return newLight;
    },

    updateLight(id: string, updates: Partial<Light>) {
      const index = this.lights.findIndex(l => l.id === id);
      if (index !== -1) {
        this.lights[index] = cleanLight({ ...this.lights[index], ...updates });
        this.saveToStorage();
      }
    },

    /** Switch a light into or out of every show without deleting it (`Light.inShow`). */
    setInShow(id: string, inShow: boolean) {
      this.updateLight(id, { inShow });
    },

    /** Keep a light in sync after its fixture was moved in the 3D ✋ Move / Adjust mode. */
    adjustLight3d(id: string, adjustment: { anchorId?: string; position3d?: Vec3; stripPoints3d?: Vec3[] }): boolean {
      const light = this.lights.find(l => l.id === id);
      if (!light) return false;
      const updates: Partial<Light> = {};
      if (adjustment.position3d) updates.position3d = { ...adjustment.position3d };
      if (adjustment.stripPoints3d) updates.stripPoints3d = adjustment.stripPoints3d.map(p => ({ ...p }));
      // an inferred light keeps living on the fixture that was moved
      const knownAnchor = light.anchorId === CUSTOM_ANCHOR_ID || isKnownAnchorId(light.anchorId);
      if (!knownAnchor && adjustment.anchorId) updates.anchorId = adjustment.anchorId;
      this.updateLight(id, updates);
      return true;
    },

    /**
     * Pick the Home Assistant light that runs a 3D item (the 🡒 "Assign" control in ✋ Move / Adjust).
     * Keeps the existing light on that item (and its timeline effects) when there is one and just
     * swaps its entity; moves an already-added light there; or creates a new light.
     */
    assignEntityToAnchor(request: {
      anchorId: string;
      entityId: string;
      name?: string;
      type?: LightType;
      supportedEffects?: string[];
      musicModeEntityId?: string;
      supportedMusicModes?: string[];
    }): { ok: boolean; message: string } {
      const entityId = request.entityId.trim();
      if (!/^(light|switch)\.[a-z0-9_]+$/.test(entityId)) return { ok: false, message: 'Pick a light or switch from Home Assistant.' };
      const capabilities = {
        supportedEffects: request.supportedEffects,
        musicModeEntityId: request.musicModeEntityId,
        supportedMusicModes: request.supportedMusicModes
      };
      const isCustom = request.anchorId.startsWith('custom:');
      const placements = resolveLightPlacements(this.lights);
      const currentIndex = isCustom
        ? this.lights.findIndex(l => `custom:${l.id}` === request.anchorId)
        : placements.findIndex(p => p.anchorId === request.anchorId);
      const existingIndex = this.lights.findIndex(l => l.entityId === entityId);
      if (existingIndex >= 0 && existingIndex === currentIndex) return { ok: true, message: 'Already assigned.' };

      if (isCustom) {
        if (currentIndex < 0) return { ok: false, message: 'That item has no light to change.' };
        if (existingIndex >= 0) return { ok: false, message: `${entityId} is already used by "${this.lights[existingIndex].name}".` };
        this.updateLight(this.lights[currentIndex].id, { entityId, type: request.type ?? this.lights[currentIndex].type, ...capabilities });
        return { ok: true, message: `Assigned ${entityId}.` };
      }

      const placement = buildPlacementForAnchor(request.anchorId);
      if (existingIndex >= 0) {
        if (currentIndex >= 0) {
          // the light that used to run this item goes back to automatic placement
          this.updateLight(this.lights[currentIndex].id, {
            anchorId: undefined, position3d: undefined, stripPoints3d: undefined, fixtureMeshType: undefined
          });
        }
        this.updateLight(this.lights[existingIndex].id, { ...placement });
        return { ok: true, message: `Moved ${entityId} onto this item.` };
      }
      if (currentIndex >= 0) {
        const current = this.lights[currentIndex];
        this.updateLight(current.id, {
          entityId,
          name: request.name?.trim() || current.name,
          type: request.type ?? current.type,
          ...capabilities
        });
        return { ok: true, message: `Assigned ${entityId}.` };
      }

      const isStrip = request.type === LightType.GoveeStrip || request.type === LightType.GoveeStripWhite;
      const count = this.lights.length;
      this.addLight({
        name: request.name?.trim() || entityId.split('.')[1].replace(/_/g, ' '),
        entityId,
        type: request.type ?? LightType.LifxBulb,
        position: { x: 120 + (count % 4) * 120, y: 100 + Math.floor(count / 4) * 120 },
        hasSegments: isStrip,
        segmentCount: isStrip ? 60 : undefined,
        ...capabilities,
        ...placement
      });
      return { ok: true, message: `Added ${entityId}.` };
    },

    /** A ➕ added asset was deleted: lights placed on it go back to automatic placement. */
    resetLightsForAnchor(anchorId: string): number {
      let count = 0;
      this.lights = this.lights.map(light => {
        const remaining = light.alsoAnchorIds?.filter(id => id !== anchorId);
        const alsoAnchorIds = remaining && remaining.length > 0 ? remaining : undefined;
        if (light.anchorId !== anchorId) {
          if (alsoAnchorIds?.length === light.alsoAnchorIds?.length) return light;
          return { ...light, alsoAnchorIds };
        }
        count++;
        return { ...light, anchorId: undefined, position3d: undefined, stripPoints3d: undefined, fixtureMeshType: undefined, alsoAnchorIds };
      });
      if (count > 0) this.saveToStorage();
      return count;
    },

    /** Replace every light (used when loading a saved show). */
    replaceLights(lights: Light[]) {
      this.clearedBackup = null;
      this.lights = lights.filter(isStoredLight).map(light => cleanLight({ ...light }));
      this.selectedLightId = null;
      this.saveToStorage();
    },

    /**
     * Add lights whose entity IDs are not configured yet (used when importing HA scripts).
     * Returns the number of lights added.
     */
    mergeLights(lights: Light[]): number {
      this.clearedBackup = null;
      const knownEntities = new Set(this.lights.map(l => l.entityId));
      const knownIds = new Set(this.lights.map(l => l.id));
      const additions = lights.filter(l => isStoredLight(l) && !knownEntities.has(l.entityId) && !knownIds.has(l.id));
      if (additions.length === 0) return 0;
      const columns = 5;
      const spacingX = this.canvasSize.width / (columns + 1);
      const offset = this.lights.length;
      additions.forEach((light, i) => {
        const slot = offset + i;
        this.lights.push(cleanLight({
          ...light,
          position: light.position && (light.position.x || light.position.y)
            ? light.position
            : { x: Math.round(spacingX * ((slot % columns) + 1)), y: Math.round(80 + Math.floor(slot / columns) * 90) }
        }));
      });
      this.saveToStorage();
      return additions.length;
    },

    deleteLight(id: string) {
      this.lights = this.lights.filter(l => l.id !== id);
      if (this.selectedLightId === id) {
        this.selectedLightId = null;
      }
      this.saveToStorage();
    },

    selectLight(id: string | null) {
      this.selectedLightId = id;
    },

    /**
     * Apply Home Assistant capability data to lights with matching entity IDs.
     * Returns the number of lights updated.
     */
    applyCapabilities(updates: LightCapabilityUpdate[]): number {
      const byEntity = new Map(updates.map(u => [u.entityId, u]));
      let updated = 0;
      this.lights = this.lights.map(light => {
        const caps = byEntity.get(light.entityId);
        // The strip's scene entity (wez) has its own effect list, which is the list of scenes this strip can run.
        const sceneCaps = light.sceneEntityId ? byEntity.get(light.sceneEntityId) : undefined;
        const sceneEffects = sceneCaps ? cleanSceneNames(sceneCaps.supportedEffects) : [];
        if (!caps && sceneEffects.length === 0) return light;
        updated++;
        if (!caps) return { ...light, sceneEffects };
        // A discovered music-mode select only fills an empty or unusable mapping; it never replaces one the user set.
        const keepUserMusicSelect = isMusicModeSelectId(light.musicModeEntityId) &&
          !!caps.musicModeEntityId && caps.musicModeEntityId !== light.musicModeEntityId;
        const next: Light = {
          ...light,
          supportedEffects: caps.supportedEffects ?? light.supportedEffects,
          // The mode list belongs to the discovered select, so it is kept out when the user's select stays.
          supportedMusicModes: keepUserMusicSelect ? light.supportedMusicModes : (caps.supportedMusicModes ?? light.supportedMusicModes),
          musicModeEntityId: isMusicModeSelectId(light.musicModeEntityId)
            ? light.musicModeEntityId
            : (caps.musicModeEntityId ?? light.musicModeEntityId)
        };
        if (sceneEffects.length > 0) next.sceneEffects = sceneEffects;
        // Never overwrite a transport the user chose; an unset transport keeps following the light type.
        if (!light.transportType && caps.transportType) {
          next.transportType = caps.transportType;
        }
        return next;
      });
      if (updated > 0) {
        this.saveToStorage();
      }
      return updated;
    },

    /**
     * Fill in missing 3D placement fields (anchorId, position3d, fixtureMeshType, stripPoints3d)
     * with inferred defaults. Never overwrites a value the user already chose.
     * Returns the number of lights changed.
     */
    applyDefault3dPlacements(): number {
      const placements = resolveLightPlacements(this.lights);
      let changed = 0;
      this.lights = this.lights.map((light, index) => {
        const p = placements[index];
        if (light.anchorId === HIDDEN_ANCHOR_ID) return light; // not on the house: nothing to place
        const next: Light = { ...light };
        let dirty = false;
        if (!next.anchorId) { next.anchorId = p.anchorId; dirty = true; }
        // a plug that also runs its neighbours (two street trees on one socket, two bushes on another);
        // an explicit list, even an empty one, is the user's choice and is never replaced
        if (next.alsoAnchorIds === undefined && next.anchorId && next.anchorId !== CUSTOM_ANCHOR_ID) {
          const also = defaultAlsoAnchorIds(next, next.anchorId);
          if (also.length > 0) { next.alsoAnchorIds = also; dirty = true; }
        }
        if (
          next.anchorId &&
          next.anchorId !== CUSTOM_ANCHOR_ID &&
          (isLegacyAnchorPosition(next.anchorId, next.position3d) || isLegacyStripPoints(next.anchorId, next.stripPoints3d))
        ) {
          const current = buildPlacementForAnchor(next.anchorId);
          next.position3d = { ...current.position3d };
          next.stripPoints3d = current.stripPoints3d?.map(pt => ({ ...pt }));
          dirty = true;
        }
        if (!next.position3d) { next.position3d = { ...p.position3d }; dirty = true; }
        if (!next.fixtureMeshType) { next.fixtureMeshType = p.fixtureMeshType; dirty = true; }
        if (!next.stripPoints3d && p.stripPoints3d) {
          next.stripPoints3d = p.stripPoints3d.map(pt => ({ ...pt }));
          dirty = true;
        }
        if (!dirty) return light;
        changed++;
        return next;
      });
      if (changed > 0) {
        this.saveToStorage();
      }
      return changed;
    },

    moveLightToPosition(id: string, x: number, y: number) {
      this.updateLight(id, { position: { x, y } });
      // Note: updateLight already calls saveToStorage()
    },

    addGroup(group: Omit<LightGroup, 'id'>) {
      const newGroup: LightGroup = {
        ...group,
        id: `group_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`
      };
      this.groups.push(newGroup);
      return newGroup;
    },

    updateGroup(id: string, updates: Partial<LightGroup>) {
      const index = this.groups.findIndex(g => g.id === id);
      if (index !== -1) {
        this.groups[index] = { ...this.groups[index], ...updates };
      }
    },

    deleteGroup(id: string) {
      this.groups = this.groups.filter(g => g.id !== id);
      // Remove group assignment from lights
      this.lights.forEach(light => {
        if (light.groupId === id) {
          this.updateLight(light.id, { groupId: undefined });
        }
      });
    },

    addLightToGroup(lightId: string, groupId: string) {
      this.updateLight(lightId, { groupId });
    },

    removeLightFromGroup(lightId: string) {
      this.updateLight(lightId, { groupId: undefined });
    },

    setCanvasSize(width: number, height: number) {
      this.canvasSize = { width, height };
      this.saveToStorage();
    },

    /**
     * Remove every light and group. With `keepBackup` the removed lights are kept in memory (not
     * persisted, so they last until the next reload) for a one-step `restoreLights()`.
     */
    clearAll(options: { keepBackup?: boolean } = {}) {
      if (options.keepBackup) {
        // a second Start Over with nothing left to clear must not throw away the first backup
        if (this.lights.length > 0) {
          this.clearedBackup = { lights: this.lights.map(l => JSON.parse(JSON.stringify(l)) as Light), groups: this.groups.map(g => ({ ...g })) };
        }
      } else {
        this.clearedBackup = null; // plain clear (Clear Saved): an older restore must not bring lights back over it
      }
      this.lights = [];
      this.groups = [];
      this.selectedLightId = null;
      this.saveToStorage();
    },

    /**
     * Undo the last `clearAll({ keepBackup: true })`. The cleared lights come back first; a light added
     * since then stays unless it duplicates a restored one (same id or entity). Returns how many lights
     * were restored.
     */
    restoreLights(): number {
      const backup = this.clearedBackup;
      if (!backup) return 0;
      const ids = new Set(backup.lights.map(l => l.id));
      const entities = new Set(backup.lights.map(l => l.entityId));
      const added = this.lights.filter(l => !ids.has(l.id) && !entities.has(l.entityId));
      this.lights = [...backup.lights, ...added];
      const groupIds = new Set(backup.groups.map(g => g.id));
      this.groups = [...backup.groups, ...this.groups.filter(g => !groupIds.has(g.id))];
      this.selectedLightId = null;
      this.clearedBackup = null;
      this.saveToStorage();
      return backup.lights.length;
    }
  }
});

