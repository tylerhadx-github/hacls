/**
 * Bundled house pack selection for the Designer / Live House 3D mesh.
 * Persists `housePackId` in localStorage; when SESSION_MODE config is available,
 * prefers the server value from GET /api/hacls/config.
 */
import { reactive } from 'vue';
import {
  SESSION_MODE,
  fetchSessionConfig,
  fetchSessionPacks,
  type SessionHousePack,
} from './haSessionApi';

export type MeshProfileId =
  | 'split_level'
  | 'ranch'
  | 'ranch_2car'
  | 'two_story_box'
  | 'cape_cod'
  | 'craftsman';

export interface HousePackSummary {
  id: string;
  name: string;
  meshProfile: MeshProfileId;
  garageSideDefault: 'left' | 'right';
}

/** Default favors the common Midwestern Christmas-lights silhouette. */
export const DEFAULT_HOUSE_PACK_ID = 'ranch_2car';

const PACK_STORAGE_KEY = 'hacls_house_pack_id';

/** Bundled fallbacks when GET /api/hacls/packs is unavailable. */
export const BUNDLED_HOUSE_PACKS: HousePackSummary[] = [
  {
    id: 'ranch_2car',
    name: 'Midwest ranch, 2-car garage',
    meshProfile: 'ranch_2car',
    garageSideDefault: 'right',
  },
  {
    id: 'ranch_1car',
    name: 'Ranch, 1-car garage',
    meshProfile: 'ranch',
    garageSideDefault: 'right',
  },
  {
    id: 'split_level_2car',
    name: 'Split-level, 2-car garage',
    meshProfile: 'split_level',
    garageSideDefault: 'right',
  },
  {
    id: 'two_story_box',
    name: 'Two-story box',
    meshProfile: 'two_story_box',
    garageSideDefault: 'right',
  },
  {
    id: 'cape_cod_1car',
    name: 'Cape Cod, 1-car garage',
    meshProfile: 'cape_cod',
    garageSideDefault: 'right',
  },
  {
    id: 'craftsman_bungalow',
    name: 'Craftsman bungalow',
    meshProfile: 'craftsman',
    garageSideDefault: 'right',
  },
];

const isMeshProfile = (value: unknown): value is MeshProfileId =>
  value === 'split_level' ||
  value === 'ranch' ||
  value === 'ranch_2car' ||
  value === 'two_story_box' ||
  value === 'cape_cod' ||
  value === 'craftsman';

export const meshProfileForPackId = (packId: string): MeshProfileId => {
  const pack = BUNDLED_HOUSE_PACKS.find((p) => p.id === packId);
  return pack?.meshProfile ?? 'split_level';
};

const readStoredPackId = (): string => {
  try {
    const stored = localStorage.getItem(PACK_STORAGE_KEY);
    if (stored && BUNDLED_HOUSE_PACKS.some((p) => p.id === stored)) return stored;
  } catch {
    // preference simply is not remembered
  }
  return DEFAULT_HOUSE_PACK_ID;
};

export const housePackState = reactive<{
  packId: string;
  packs: HousePackSummary[];
  loaded: boolean;
}>({
  packId: typeof localStorage !== 'undefined' ? readStoredPackId() : DEFAULT_HOUSE_PACK_ID,
  packs: [...BUNDLED_HOUSE_PACKS],
  loaded: false,
});

export const currentMeshProfile = (): MeshProfileId => meshProfileForPackId(housePackState.packId);

export const setHousePackId = (packId: string): void => {
  const resolved = BUNDLED_HOUSE_PACKS.some((p) => p.id === packId)
    ? packId
    : housePackState.packs.some((p) => p.id === packId)
      ? packId
      : DEFAULT_HOUSE_PACK_ID;
  housePackState.packId = resolved;
  try {
    localStorage.setItem(PACK_STORAGE_KEY, resolved);
  } catch {
    // preference simply is not remembered
  }
};

const normalizePack = (row: SessionHousePack | HousePackSummary): HousePackSummary | null => {
  if (!row || typeof row.id !== 'string' || !row.id) return null;
  const meshProfile = isMeshProfile(row.meshProfile)
    ? row.meshProfile
    : meshProfileForPackId(row.id);
  const garageSideDefault =
    row.garageSideDefault === 'left' || row.garageSideDefault === 'right'
      ? row.garageSideDefault
      : 'right';
  return {
    id: row.id,
    name: typeof row.name === 'string' && row.name ? row.name : row.id,
    meshProfile,
    garageSideDefault,
  };
};

/** Load pack list + preferred id from session config when available. */
export const refreshHousePacks = async (): Promise<void> => {
  let packs = [...BUNDLED_HOUSE_PACKS];
  if (SESSION_MODE) {
    try {
      const remote = await fetchSessionPacks();
      const normalized = remote.map(normalizePack).filter((p): p is HousePackSummary => p !== null);
      if (normalized.length > 0) packs = normalized;
    } catch {
      // 404 / stub during parallel merge — keep bundled list
    }
    try {
      const config = await fetchSessionConfig();
      const fromConfig = config.housePackId;
      if (typeof fromConfig === 'string' && fromConfig) {
        const known = packs.some((p) => p.id === fromConfig);
        setHousePackId(known ? fromConfig : DEFAULT_HOUSE_PACK_ID);
      }
    } catch {
      // config endpoint may not exist yet
    }
  }
  housePackState.packs = packs;
  if (!packs.some((p) => p.id === housePackState.packId)) {
    setHousePackId(DEFAULT_HOUSE_PACK_ID);
  }
  housePackState.loaded = true;
};
