/**
 * Pure (three.js-free) data and logic for the 3D house preview:
 * named fixture anchors, default placement inference and per-light state types.
 *
 * Keeping this free of `three` lets stores and forms import it without pulling the
 * three.js vendor chunk into the main bundle. `houseModel3d.ts` re-exports everything here.
 *
 * Coordinate frame (metres, house-local, "garage on the right" baseline, matching the real house):
 *   +x = right when looking at the house from the street, +y = up, +z = toward the street.
 *   x < 0 is the two-story split-level wing, x > 0 the single-story garage + entry wing.
 * Flipping the garage side mirrors the whole layout, so anchors keep their meaning.
 */
import type { FixtureMeshType, Light } from '../types/models';
import { LightType } from '../types/models';

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface RGB {
  r: number;
  g: number;
  b: number;
}

/**
 * Display state for one light or one anchor.
 * `color` + `brightness` (0-100) describe a single colour; `segmentColors` are FINAL display
 * colours (brightness already applied) in visual order along the strip polyline.
 */
export interface Light3dState {
  color: RGB;
  brightness: number;
  isOn: boolean;
  segmentColors?: RGB[];
}

/** Keyed by light id, or by `anchor:<anchorId>` for fixtures that have no light assigned. */
export type Light3dStates = Record<string, Light3dState>;

export interface House3dAnchor {
  id: string;
  label: string;
  fixtureMeshType: FixtureMeshType;
  position: Vec3;
  /** Polyline for strips (absolute house-local coordinates). */
  stripPoints?: Vec3[];
  /** Visual scale / size hint (tree height in metres, bush / lamp post / prop scale multiplier). */
  size?: number;
  /** Tree style; custom trees default to a conifer. */
  variant?: 'deciduous' | 'conifer';
  /** Spawned from ➕ Add Asset (stored in this browser, can be renamed / deleted). */
  userAdded?: boolean;
}

export const CUSTOM_ANCHOR_ID = 'custom';
/** The light is real but not part of the house (an indoor lamp): it is never drawn in 3D. */
export const HIDDEN_ANCHOR_ID = 'none';
export const DEFAULT_STRIP_SEGMENTS_3D = 24;
export const MAX_STRIP_SEGMENTS_3D = 48;
const MIN_STRIP_SEGMENTS_3D = 6;

const anchor = (a: House3dAnchor): House3dAnchor => a;

/**
 * Key dimensions of the procedural house (see `buildHouse` in houseModel3d.ts), shared so the
 * fixtures sit flush on the walls and eaves.
 */
export const HOUSE_DIMENSIONS = {
  /** Two-story wing spans x -8..0. Brick lower level front face, set back under the cantilever. */
  wingX0: -8,
  wingX1: 0,
  wingBack: -6.4,
  lowerFront: 0.25,
  upperFront: 0.6,
  /** Top of the brick lower level / underside of the cantilevered upper story. */
  floorY: 2.4,
  upperTopY: 5.0,
  /** Hip roof eave (with overhang). */
  hipEaveY: 5.0,
  hipOverhang: 0.45,
  /** Garage + entry wing spans x 0..9.2. */
  garageX1: 9.2,
  garageFront: -0.4,
  garageBack: -7.0,
  garageWallY: 2.75,
  garageEaveFront: 0.2,
  /** Entry alcove in the inside corner (x 0..1.9), recessed behind the garage face. */
  entryX1: 1.9,
  entryFront: -1.3,
  /** One 16 ft sectional door. */
  garageDoorX0: 3.4,
  garageDoorX1: 8.28,
  garageDoorH: 2.13
} as const;

const D = HOUSE_DIMENSIONS;
const hipEaveFrontZ = D.upperFront + D.hipOverhang;
const hipEaveX0 = D.wingX0 - D.hipOverhang;
const hipEaveX1 = D.wingX1 + D.hipOverhang;
const garageEaveX1 = D.garageX1 + 0.45;
/** Just below the fascia/gutter and just behind its face, under the eave overhang. */
const garageGutterY = D.garageWallY - 0.23;
const garageGutterZ = D.garageEaveFront - 0.03;
/** Rear eave of the garage roof (the roof overhangs the back wall by 0.45 m). */
const garageRearGutterZ = D.garageBack - 0.45 + 0.03;
const hipGutterY = D.hipEaveY - 0.26;
const hipGutterZ = hipEaveFrontZ - 0.05;

export const HOUSE_3D_ANCHOR_LIST: House3dAnchor[] = [
  anchor({ id: 'entryway_sconce', label: 'Entryway Light', fixtureMeshType: 'sconce', position: { x: 0.32, y: 1.9, z: D.entryFront + 0.01 } }),
  anchor({ id: 'garage_left_sconce', label: 'Left Garage Light', fixtureMeshType: 'sconce', position: { x: 2.95, y: 1.9, z: D.garageFront + 0.01 } }),
  anchor({ id: 'garage_right_sconce', label: 'Right Garage Light', fixtureMeshType: 'sconce', position: { x: 8.74, y: 1.9, z: D.garageFront + 0.01 } }),
  anchor({ id: 'yard_lamp_post', label: 'Yard Lamp Post', fixtureMeshType: 'lamp_post', position: { x: 2.1, y: 0, z: 1.25 } }),
  anchor({ id: 'front_bushes_left', label: 'Front Bushes (Left)', fixtureMeshType: 'bush', position: { x: -4.3, y: 0, z: 1.2 }, size: 1 }),
  anchor({ id: 'front_bushes_right', label: 'Front Bushes (Right)', fixtureMeshType: 'bush', position: { x: -0.95, y: 0, z: 1.15 }, size: 0.9 }),
  anchor({ id: 'front_yard_tree', label: 'Front Yard Tree (Left)', fixtureMeshType: 'tree', position: { x: -6.6, y: 0, z: 11.7 }, size: 9.5, variant: 'deciduous' }),
  anchor({ id: 'side_yard_tree', label: 'Front Yard Tree (Right)', fixtureMeshType: 'tree', position: { x: -0.9, y: 0, z: 11.7 }, size: 7.5, variant: 'deciduous' }),
  anchor({ id: 'downstairs_window', label: 'Downstairs Window', fixtureMeshType: 'window', position: { x: -2.4, y: 1.05, z: D.lowerFront + 0.01 } }),
  // The real strips hang straight under the gutters (not around the garage door).
  anchor({
    id: 'garage_strip',
    label: '2-Car Garage Gutter Strip',
    fixtureMeshType: 'strip',
    position: { x: 4.85, y: garageGutterY, z: garageGutterZ },
    stripPoints: [
      { x: D.wingX1 + 0.1, y: garageGutterY, z: garageGutterZ },
      { x: garageEaveX1 - 0.05, y: garageGutterY, z: garageGutterZ }
    ]
  }),
  anchor({
    id: 'roof_strip',
    label: 'Upper Roofline Gutter Strip',
    fixtureMeshType: 'strip',
    position: { x: -4, y: hipGutterY, z: hipGutterZ },
    stripPoints: [
      { x: hipEaveX0 + 0.05, y: hipGutterY, z: hipGutterZ - 1.2 },
      { x: hipEaveX0 + 0.05, y: hipGutterY, z: hipGutterZ },
      { x: hipEaveX1 - 0.05, y: hipGutterY, z: hipGutterZ },
      { x: hipEaveX1 - 0.05, y: hipGutterY, z: hipGutterZ - 1.2 }
    ]
  }),
  anchor({
    id: 'underglow_strip',
    label: 'Cantilever Underglow Strip',
    fixtureMeshType: 'strip',
    position: { x: -4, y: D.floorY - 0.1, z: 0.48 },
    stripPoints: [
      { x: D.wingX0 + 0.1, y: D.floorY - 0.1, z: 0.48 },
      { x: D.wingX1 - 0.1, y: D.floorY - 0.1, z: 0.48 }
    ]
  }),
  anchor({
    id: 'backyard_strip',
    label: 'Rear Garage Gutter Strip (Backyard)',
    fixtureMeshType: 'strip',
    position: { x: 4.85, y: garageGutterY, z: garageRearGutterZ },
    stripPoints: [
      { x: garageEaveX1 - 0.05, y: garageGutterY, z: garageRearGutterZ },
      { x: D.wingX1 + 0.1, y: garageGutterY, z: garageRearGutterZ }
    ]
  })
];

/** Null-prototype so untrusted ids such as `constructor` never resolve to an inherited member. */
export const HOUSE_3D_ANCHORS: Record<string, House3dAnchor> = Object.assign(
  Object.create(null) as Record<string, House3dAnchor>,
  Object.fromEntries(HOUSE_3D_ANCHOR_LIST.map(a => [a.id, a]))
);

const v = (x: number, y: number, z: number): Vec3 => ({ x, y, z });

/**
 * Default anchor positions from earlier house layouts (the garage-on-the-left house, then the
 * first garage-on-the-right strips). Lights saved with one of these exact positions follow the
 * current default instead of staying in the old spot.
 */
const LEGACY_ANCHOR_POSITIONS: Record<string, Vec3[]> = {
  entryway_sconce: [v(1.05, 1.9, 0.52)],
  garage_left_sconce: [v(-8.75, 1.9, 3.02)],
  garage_right_sconce: [v(-1.78, 1.9, 3.02)],
  yard_lamp_post: [v(1.7, 0, 6.4)],
  front_bushes_left: [v(-1.0, 0, 1.7)],
  front_bushes_right: [v(2.7, 0, 1.5)],
  front_yard_tree: [v(8.8, 0, 8.4)],
  side_yard_tree: [v(11.8, 0, -0.5), v(13.6, 0, -2.2)],
  downstairs_window: [v(5.05, 0.95, -0.58)],
  garage_strip: [v(-5.25, 1.25, 3.08), v(5.84, 1.15, -0.3), v(5.84, 1.15, -0.35)],
  roof_strip: [v(3.0, 4.6, 1.0), v(0.6, 3.8, 0.6)],
  underglow_strip: [v(5.4, 2.5, 0.46), v(-4, 2.33, 0.48)],
  backyard_strip: [v(2.75, 2.7, -10.05), v(-4, 2.6, -10.25), v(-4, 2.4, -10.28)]
};

/** Default strip polylines from earlier layouts, including the U-shape around the garage door. */
const LEGACY_STRIP_POINTS: Record<string, Vec3[][]> = {
  garage_strip: [
    [v(-8.5, 0.1, 3.08), v(-8.5, 2.4, 3.08), v(-2.0, 2.4, 3.08), v(-2.0, 0.1, 3.08)],
    [v(3.3, 0.08, -0.3), v(3.3, 2.28, -0.3), v(8.38, 2.28, -0.3), v(8.38, 0.08, -0.3)],
    [v(3.3, 0.08, -0.35), v(3.3, 2.25, -0.35), v(8.38, 2.25, -0.35), v(8.38, 0.08, -0.35)]
  ],
  roof_strip: [
    [v(-1.5, 3.35, 1.0), v(3.05, 3.35, 1.0), v(3.05, 5.45, 1.0), v(5.35, 6.8, 1.0), v(7.65, 5.45, 1.0)],
    [v(9.65, 2.67, 0.3), v(0.08, 2.67, 0.3), v(0.08, 4.88, 0.68), v(0.45, 4.92, 1.14), v(-8.45, 4.92, 1.14)],
    [v(9.65, 2.7, 0.23), v(0.06, 2.7, 0.23), v(0.06, 4.88, 0.66), v(0.45, 4.92, 1.08), v(-8.45, 4.92, 1.08)]
  ],
  underglow_strip: [
    [v(3.6, 2.52, 0.46), v(7.12, 2.52, 0.46), v(7.12, 2.52, -3.2)],
    [v(-7.9, 2.33, 0.48), v(-0.1, 2.33, 0.48)]
  ],
  backyard_strip: [
    [v(-1.27, 3.03, -6.1), v(-1.27, 2.64, -10.06), v(6.77, 2.64, -10.06), v(6.77, 3.03, -6.1)],
    [v(-7.75, 2.86, -6.45), v(-7.75, 2.48, -10.27), v(-0.25, 2.48, -10.27), v(-0.25, 2.86, -6.45)],
    [v(-7.75, 2.4, -10.28), v(-0.25, 2.4, -10.28)]
  ]
};

const samePosition = (a: Vec3, b: Vec3): boolean =>
  Math.abs(a.x - b.x) < 1e-3 && Math.abs(a.y - b.y) < 1e-3 && Math.abs(a.z - b.z) < 1e-3;

const samePolyline = (a: Vec3[], b: Vec3[]): boolean =>
  a.length === b.length && a.every((p, i) => samePosition(p, b[i]));

/** True when a preset light still carries a default position from an earlier house layout. */
const ownEntry = <T>(table: Record<string, T>, key: string | undefined): T | undefined =>
  key && Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;

export const isLegacyAnchorPosition = (anchorId: string | undefined, saved: Vec3 | undefined): boolean => {
  const legacy = ownEntry(LEGACY_ANCHOR_POSITIONS, anchorId);
  return !!saved && !!legacy && legacy.some(p => samePosition(saved, p));
};

/** True when a preset strip light still carries default strip points from an earlier layout. */
export const isLegacyStripPoints = (anchorId: string | undefined, saved: Vec3[] | undefined): boolean => {
  const legacy = ownEntry(LEGACY_STRIP_POINTS, anchorId);
  return !!saved && !!legacy && legacy.some(points => samePolyline(saved, points));
};

/** A saved preset position, or undefined when it is a stock default that should follow the anchor. */
const presetPosition = (anchorId: string, saved: Vec3 | undefined): Vec3 | undefined => {
  if (!saved || isLegacyAnchorPosition(anchorId, saved)) return undefined;
  const stock = getBaseAnchor(anchorId);
  return stock && samePosition(saved, stock.position) ? undefined : saved;
};

// ---------------------------------------------------------------------------
// Fixture adjustments (✋ Move / Adjust), persisted per browser
// ---------------------------------------------------------------------------

/**
 * A moved/resized fixture. Keyed by anchor id for preset fixtures, or by `custom:<lightId>` for
 * custom fixtures (only `size` applies there; their position lives on the light).
 */
export interface House3dAnchorOverride {
  position?: Vec3;
  stripPoints?: Vec3[];
  size?: number;
}

export type House3dAnchorOverrides = Record<string, House3dAnchorOverride>;

export const ANCHOR_OVERRIDES_KEY = 'audioanalyzer_house3d_anchor_overrides';
const MAX_OVERRIDE_STRIP_POINTS = 32;

const isVec3 = (value: unknown): value is Vec3 => {
  if (!value || typeof value !== 'object') return false;
  const p = value as Record<string, unknown>;
  return [p.x, p.y, p.z].every(n => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) < 500);
};

const sanitizeOverrides = (raw: unknown): House3dAnchorOverrides => {
  const result: House3dAnchorOverrides = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result;
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (id === '__proto__' || id === 'constructor' || id === 'prototype') continue;
    if (!value || typeof value !== 'object') continue;
    const o = value as Record<string, unknown>;
    const entry: House3dAnchorOverride = {};
    if (isVec3(o.position)) entry.position = { x: o.position.x, y: o.position.y, z: o.position.z };
    if (
      Array.isArray(o.stripPoints) &&
      o.stripPoints.length >= 2 &&
      o.stripPoints.length <= MAX_OVERRIDE_STRIP_POINTS &&
      o.stripPoints.every(isVec3)
    ) {
      entry.stripPoints = (o.stripPoints as Vec3[]).map(p => ({ x: p.x, y: p.y, z: p.z }));
    }
    if (typeof o.size === 'number' && Number.isFinite(o.size) && o.size > 0 && o.size < 50) entry.size = o.size;
    if (Object.keys(entry).length > 0) result[id] = entry;
  }
  return result;
};

let overrideCache: House3dAnchorOverrides | null = null;

export const loadAnchorOverrides = (): House3dAnchorOverrides => {
  if (!overrideCache) {
    try {
      overrideCache = sanitizeOverrides(JSON.parse(localStorage.getItem(ANCHOR_OVERRIDES_KEY) ?? '{}'));
    } catch {
      overrideCache = {};
    }
  }
  return overrideCache;
};

/** Re-read overrides from storage (another tab or the kiosk changed them). */
export const reloadAnchorOverrides = (): House3dAnchorOverrides => {
  overrideCache = null;
  return loadAnchorOverrides();
};

const persistAnchorOverrides = (): void => {
  try {
    const all = loadAnchorOverrides();
    if (Object.keys(all).length === 0) localStorage.removeItem(ANCHOR_OVERRIDES_KEY);
    else localStorage.setItem(ANCHOR_OVERRIDES_KEY, JSON.stringify(all));
  } catch {
    // storage unavailable: adjustments still apply for this session
  }
};

export const getAnchorOverride = (id: string): House3dAnchorOverride | undefined => loadAnchorOverrides()[id];

export const setAnchorOverride = (id: string, patch: House3dAnchorOverride): void => {
  const all = loadAnchorOverrides();
  const merged = sanitizeOverrides({ [id]: { ...all[id], ...patch } })[id];
  if (merged) all[id] = merged;
  persistAnchorOverrides();
};

export const clearAnchorOverride = (id: string): void => {
  const all = loadAnchorOverrides();
  if (!(id in all)) return;
  delete all[id];
  persistAnchorOverrides();
};

export const clearAllAnchorOverrides = (): void => {
  overrideCache = {};
  persistAnchorOverrides();
};

/** A built-in anchor or a user-added asset, without move/resize overrides. */
export const getBaseAnchor = (id: string): House3dAnchor | undefined =>
  HOUSE_3D_ANCHORS[id] ?? getUserAsset(id);

export const isKnownAnchorId = (id: string | undefined): boolean => !!id && !!getBaseAnchor(id);

/** A preset anchor with the user's saved adjustments applied (user assets carry their own position). */
export const getEffectiveAnchor = (id: string): House3dAnchor | undefined => {
  const base = HOUSE_3D_ANCHORS[id];
  if (!base) return getUserAsset(id);
  const o = loadAnchorOverrides()[id];
  if (!o) return base;
  return {
    ...base,
    position: o.position ? { ...o.position } : base.position,
    stripPoints: o.stripPoints && base.stripPoints ? o.stripPoints.map(p => ({ ...p })) : base.stripPoints,
    size: o.size ?? base.size
  };
};

export const getEffectiveAnchorList = (): House3dAnchor[] => [
  ...HOUSE_3D_ANCHOR_LIST.map(a => getEffectiveAnchor(a.id) ?? a),
  ...loadUserAssets()
];

export const FIXTURE_MESH_TYPES: Array<{ value: FixtureMeshType; label: string }> = [
  { value: 'sconce', label: 'Wall Sconce / Coach Light' },
  { value: 'lamp_post', label: 'Lamp Post' },
  { value: 'strip', label: 'LED Strip (segments)' },
  { value: 'bush', label: 'Bush with Mini Lights' },
  { value: 'tree', label: 'Tree with Mini Lights' },
  { value: 'window', label: 'Window Glow' },
  { value: 'flood', label: 'Flood Light' },
  { value: 'deer', label: 'Lit Reindeer' },
  { value: 'snowman', label: 'Lit Snowman' }
];

export const isFixtureMeshType = (value: unknown): value is FixtureMeshType =>
  typeof value === 'string' && FIXTURE_MESH_TYPES.some(t => t.value === value);

// ---------------------------------------------------------------------------
// ➕ Add Asset: user-spawned fixtures, persisted per browser
// ---------------------------------------------------------------------------

export const USER_ASSETS_KEY = 'audioanalyzer_house3d_user_assets';
export const MAX_USER_ASSETS = 60;
const USER_ASSET_ID = /^user_[a-z0-9]{4,32}$/;
const MAX_ASSET_LABEL = 60;

export type House3dAssetKind =
  | 'bare_tree'
  | 'pine_tree'
  | 'bush'
  | 'strip'
  | 'sconce'
  | 'lamp_post'
  | 'flood'
  | 'window'
  | 'deer'
  | 'snowman';

export interface House3dAssetPreset {
  kind: House3dAssetKind;
  icon: string;
  label: string;
  fixtureMeshType: FixtureMeshType;
  variant?: 'deciduous' | 'conifer';
  size?: number;
  /** Spawn height (metres). */
  y: number;
  /** Yard props spawn out front; wall items spawn on the front wall. */
  spot: 'yard' | 'wall';
}

export const HOUSE_3D_ASSET_PRESETS: House3dAssetPreset[] = [
  { kind: 'bare_tree', icon: '🌳', label: 'Bare Tree', fixtureMeshType: 'tree', variant: 'deciduous', size: 7.5, y: 0, spot: 'yard' },
  { kind: 'pine_tree', icon: '🌲', label: 'Pine Tree', fixtureMeshType: 'tree', variant: 'conifer', size: 4.6, y: 0, spot: 'yard' },
  { kind: 'bush', icon: '🌿', label: 'Bush', fixtureMeshType: 'bush', size: 1, y: 0, spot: 'yard' },
  { kind: 'strip', icon: '〰️', label: 'LED Strip', fixtureMeshType: 'strip', y: 2.4, spot: 'yard' },
  { kind: 'sconce', icon: '🏮', label: 'Wall Sconce', fixtureMeshType: 'sconce', y: 1.9, spot: 'wall' },
  { kind: 'lamp_post', icon: '🚏', label: 'Lamp Post', fixtureMeshType: 'lamp_post', size: 1, y: 0, spot: 'yard' },
  { kind: 'flood', icon: '🔦', label: 'Flood Light', fixtureMeshType: 'flood', y: 0.25, spot: 'yard' },
  { kind: 'window', icon: '🪟', label: 'Window', fixtureMeshType: 'window', y: 1.5, spot: 'wall' },
  { kind: 'deer', icon: '🦌', label: 'Lit Reindeer', fixtureMeshType: 'deer', size: 1, y: 0, spot: 'yard' },
  { kind: 'snowman', icon: '⛄', label: 'Lit Snowman', fixtureMeshType: 'snowman', size: 1, y: 0, spot: 'yard' }
];

/** Strip control characters and markup-ish characters from a user-typed name. */
export const cleanAssetLabel = (value: unknown): string =>
  typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f<>{}]/g, '').trim().slice(0, MAX_ASSET_LABEL)
    : '';

const defaultLabelFor = (type: FixtureMeshType): string =>
  FIXTURE_MESH_TYPES.find(t => t.value === type)?.label ?? 'Asset';

/**
 * Validate untrusted asset records (localStorage, imported show files). Builds fresh objects with
 * known fields only; ids must match `user_<a-z0-9>` so `__proto__` / `constructor` / `prototype`
 * can never become keys.
 */
export const sanitizeUserAssets = (raw: unknown): House3dAnchor[] => {
  if (!Array.isArray(raw)) return [];
  const result: House3dAnchor[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (result.length >= MAX_USER_ASSETS) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const a = item as Record<string, unknown>;
    if (typeof a.id !== 'string' || !USER_ASSET_ID.test(a.id) || seen.has(a.id)) continue;
    if (!isFixtureMeshType(a.fixtureMeshType) || !isVec3(a.position)) continue;
    const type = a.fixtureMeshType;
    const position = { x: a.position.x, y: a.position.y, z: a.position.z };
    const asset: House3dAnchor = {
      id: a.id,
      label: cleanAssetLabel(a.label) || defaultLabelFor(type),
      fixtureMeshType: type,
      position,
      userAdded: true
    };
    if (type === 'strip') {
      const points = a.stripPoints;
      asset.stripPoints =
        Array.isArray(points) && points.length >= 2 && points.length <= MAX_OVERRIDE_STRIP_POINTS && points.every(isVec3)
          ? (points as Vec3[]).map(p => ({ x: p.x, y: p.y, z: p.z }))
          : buildDefaultStripAround(position);
    }
    if (typeof a.size === 'number' && Number.isFinite(a.size) && a.size > 0 && a.size < 50) asset.size = a.size;
    if (type === 'tree') asset.variant = a.variant === 'conifer' ? 'conifer' : 'deciduous';
    seen.add(asset.id);
    result.push(asset);
  }
  return result;
};

let userAssetCache: House3dAnchor[] | null = null;
const userAssetListeners = new Set<() => void>();

export const loadUserAssets = (): House3dAnchor[] => {
  if (!userAssetCache) {
    try {
      userAssetCache = sanitizeUserAssets(JSON.parse(localStorage.getItem(USER_ASSETS_KEY) ?? '[]'));
    } catch {
      userAssetCache = [];
    }
  }
  return userAssetCache;
};

/** Re-read user assets from storage (another tab or the kiosk changed them). */
export const reloadUserAssets = (): House3dAnchor[] => {
  userAssetCache = null;
  return loadUserAssets();
};

const persistUserAssets = (): void => {
  try {
    const all = loadUserAssets();
    if (all.length === 0) localStorage.removeItem(USER_ASSETS_KEY);
    else localStorage.setItem(USER_ASSETS_KEY, JSON.stringify(all));
  } catch {
    // storage unavailable: assets still exist for this session
  }
};

/** Notified when assets change from outside the 3D scene (e.g. a saved show was loaded). */
export const subscribeUserAssets = (listener: () => void): (() => void) => {
  userAssetListeners.add(listener);
  return () => userAssetListeners.delete(listener);
};

export const getUserAsset = (id: string): House3dAnchor | undefined =>
  id.startsWith('user_') ? loadUserAssets().find(a => a.id === id) : undefined;

const newUserAssetId = (): string => {
  const taken = new Set(loadUserAssets().map(a => a.id));
  let id = '';
  do {
    id = `user_${Date.now().toString(36)}${Math.floor(Math.random() * 36 ** 4).toString(36).padStart(4, '0')}`;
  } while (taken.has(id));
  return id;
};

/** Store a new asset (validated). Returns the stored record, or null when the limit is reached. */
const storeUserAsset = (draft: Omit<House3dAnchor, 'id' | 'userAdded'>): House3dAnchor | null => {
  const all = loadUserAssets();
  if (all.length >= MAX_USER_ASSETS) return null;
  const [asset] = sanitizeUserAssets([{ ...draft, id: newUserAssetId() }]);
  if (!asset) return null;
  all.push(asset);
  persistUserAssets();
  return asset;
};

export const updateUserAsset = (
  id: string,
  patch: Partial<Pick<House3dAnchor, 'label' | 'position' | 'stripPoints' | 'size'>>
): House3dAnchor | undefined => {
  const all = loadUserAssets();
  const index = all.findIndex(a => a.id === id);
  if (index < 0) return undefined;
  const [next] = sanitizeUserAssets([{ ...all[index], ...patch }]);
  if (!next) return undefined;
  all[index] = next;
  persistUserAssets();
  return next;
};

/**
 * Ids the user deleted. Saved shows snapshot the assets that existed when they were saved, so
 * without this list loading an older show would bring a deleted prop back.
 */
const DELETED_ASSETS_KEY = 'audioanalyzer_house3d_deleted_assets';
const MAX_DELETED_ASSET_IDS = 500;

const loadDeletedAssetIds = (): Set<string> => {
  try {
    const parsed = JSON.parse(localStorage.getItem(DELETED_ASSETS_KEY) ?? '[]');
    return new Set(Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string' && USER_ASSET_ID.test(id)) : []);
  } catch {
    return new Set();
  }
};

const rememberDeletedAssets = (ids: string[]): void => {
  if (ids.length === 0) return;
  try {
    const all = loadDeletedAssetIds();
    ids.forEach(id => all.add(id));
    localStorage.setItem(DELETED_ASSETS_KEY, JSON.stringify([...all].slice(-MAX_DELETED_ASSET_IDS)));
  } catch {
    // storage unavailable: the deletion still applies to this session
  }
};

export const removeUserAsset = (id: string): boolean => {
  const all = loadUserAssets();
  const index = all.findIndex(a => a.id === id);
  if (index < 0) return false;
  all.splice(index, 1);
  persistUserAssets();
  rememberDeletedAssets([id]);
  return true;
};

export const clearUserAssets = (): string[] => {
  const ids = loadUserAssets().map(a => a.id);
  userAssetCache = [];
  persistUserAssets();
  rememberDeletedAssets(ids);
  return ids;
};

/** Add or replace assets by id (used when restoring a saved show); keeps the user's other assets. */
export const mergeUserAssets = (incoming: unknown): number => {
  const deleted = loadDeletedAssetIds();
  const assets = sanitizeUserAssets(incoming).filter(asset => !deleted.has(asset.id));
  if (assets.length === 0) return 0;
  const byId = new Map(loadUserAssets().map(a => [a.id, a]));
  for (const asset of assets) byId.set(asset.id, asset);
  userAssetCache = [...byId.values()].slice(0, MAX_USER_ASSETS);
  persistUserAssets();
  userAssetListeners.forEach(listener => listener());
  return assets.length;
};

const MIN_ASSET_SPACING = 0.8;

const anchorCenter = (a: House3dAnchor): Vec3 => {
  const points = a.stripPoints;
  if (a.fixtureMeshType !== 'strip' || !points?.length) return a.position;
  const sum = points.reduce((acc, p) => ({ x: acc.x + p.x, y: acc.y + p.y, z: acc.z + p.z }), { x: 0, y: 0, z: 0 });
  return { x: sum.x / points.length, y: sum.y / points.length, z: sum.z / points.length };
};

/** First spot near `base` with no other fixture within 0.8 m (yard spots also step toward the street). */
const findFreeSpot = (base: Vec3, spot: 'yard' | 'wall'): Vec3 => {
  const centers = getEffectiveAnchorList().map(anchorCenter);
  const free = (p: Vec3) => centers.every(c => Math.hypot(c.x - p.x, c.z - p.z) >= MIN_ASSET_SPACING);
  const rows = spot === 'yard' ? 4 : 1;
  const columns = spot === 'yard' ? 9 : 17;
  for (let row = 0; row < rows; row++) {
    for (let k = 0; k < columns; k++) {
      const dx = (k % 2 === 1 ? 1 : -1) * Math.ceil(k / 2);
      const candidate = { x: base.x + dx, y: base.y, z: base.z + row };
      if (free(candidate)) return candidate;
    }
  }
  return { ...base };
};

const round3 = (n: number): number => Math.round(n * 1000) / 1000;
const roundVec = (p: Vec3): Vec3 => ({ x: round3(p.x), y: round3(p.y), z: round3(p.z) });

/** Create and store a new asset from the ➕ Add Asset picker. Null when the 60-asset limit is reached. */
export const spawnUserAsset = (kind: House3dAssetKind): House3dAnchor | null => {
  const preset = HOUSE_3D_ASSET_PRESETS.find(p => p.kind === kind);
  if (!preset) return null;
  const base = preset.spot === 'wall' ? { x: 0, y: preset.y, z: 0.3 } : { x: 0, y: preset.y, z: 5.5 };
  const position = roundVec(findFreeSpot(base, preset.spot));
  const taken = new Set(getEffectiveAnchorList().map(a => a.label));
  let label = preset.label;
  for (let n = 2; taken.has(label); n++) label = `${preset.label} ${n}`;
  return storeUserAsset({
    label,
    fixtureMeshType: preset.fixtureMeshType,
    position,
    stripPoints: preset.fixtureMeshType === 'strip' ? buildDefaultStripAround(position, 3) : undefined,
    size: preset.size,
    variant: preset.variant
  });
};

/** Clone any fixture (as currently placed) into a new user asset 1.2 m to the right. */
export const duplicateAsUserAsset = (source: House3dAnchor, position: Vec3, stripPoints?: Vec3[]): House3dAnchor | null => {
  const shift = 1.2;
  const target = findFreeSpot({ x: position.x + shift, y: position.y, z: position.z }, 'wall');
  const dx = target.x - position.x;
  const dz = target.z - position.z;
  const points = source.fixtureMeshType === 'strip'
    ? (stripPoints ?? source.stripPoints ?? buildDefaultStripAround(position)).map(p => roundVec({ x: p.x + dx, y: p.y, z: p.z + dz }))
    : undefined;
  const copyLabel = `${source.label.replace(/ \(copy\)$/, '')} (copy)`.slice(0, MAX_ASSET_LABEL);
  return storeUserAsset({
    label: copyLabel,
    fixtureMeshType: source.fixtureMeshType,
    position: roundVec(target),
    stripPoints: points,
    size: source.size,
    variant: source.fixtureMeshType === 'tree' ? source.variant ?? 'conifer' : undefined
  });
};

export interface Placement3d {
  anchorId: string;
  position3d: Vec3;
  fixtureMeshType: FixtureMeshType;
  stripPoints3d?: Vec3[];
}

export interface ResolvedPlacement extends Placement3d {
  lightId: string;
  /** True when the anchor was inferred (the light had no anchorId / position3d). */
  inferred: boolean;
}

interface PlacementContext {
  taken: Set<string>;
  bulbCursor: number;
  switchCount: number;
}

export const createPlacementContext = (taken: Iterable<string> = []): PlacementContext => ({
  taken: new Set(taken),
  bulbCursor: 0,
  switchCount: 0
});

const STRIP_ANCHOR_ORDER = ['garage_strip', 'roof_strip', 'underglow_strip', 'backyard_strip'];
const SWITCH_ANCHOR_ORDER = ['front_bushes_left', 'front_yard_tree', 'front_bushes_right', 'side_yard_tree'];
const BULB_ANCHOR_ORDER = [
  'entryway_sconce',
  'garage_left_sconce',
  'garage_right_sconce',
  'yard_lamp_post',
  'front_bushes_right',
  'side_yard_tree'
];

const lightKey = (light: Pick<Light, 'entityId' | 'name'>): string =>
  `${light.entityId ?? ''} ${light.name ?? ''}`.toLowerCase();

/** The user's H6175/H6176 strips are often imported as bulbs, so detect strips by name too. */
export const isStripLikeLight = (light: Light): boolean => {
  const key = lightKey(light);
  return (
    light.type === LightType.GoveeStrip ||
    light.type === LightType.GoveeStripWhite ||
    light.fixtureMeshType === 'strip' ||
    /h617[56]/.test(key) ||
    key.includes('strip')
  );
};

const isSwitchLight = (light: Light): boolean =>
  (light.entityId ?? '').toLowerCase().startsWith('switch.') || light.type === LightType.GeenioSocket;

const firstFree = (order: string[], ctx: PlacementContext, start = 0): string | undefined => {
  for (let i = 0; i < order.length; i++) {
    const id = order[(start + i) % order.length];
    if (!ctx.taken.has(id)) return id;
  }
  return undefined;
};

const preferredFirst = (preferred: string, order: string[]): string[] => [
  preferred,
  ...order.filter(id => id !== preferred)
];

/** Plug socket 1 ("White tree of gondor"): the two front bushes and a bare tree. */
const isBushSwitch = (key: string): boolean => /switch_1\b|socket_1\b|gondor/.test(key);
/** Plug socket 2 ("Street Christmas Tree Lights"): the two trees by the street. */
const isStreetTreeSwitch = (key: string): boolean => /switch_2\b|socket_2\b|street/.test(key);

/**
 * Items a freshly placed plug also runs. The bare tree on the bush plug is not a built-in item
 * (it is one the user adds with ➕ Add Asset), so it is ticked by hand in "Same switch also lights up…".
 */
export const defaultAlsoAnchorIds = (light: Light, primaryId: string): string[] => {
  if (!isSwitchLight(light)) return [];
  const key = lightKey(light);
  const inGroup = (group: string[]) => (group.includes(primaryId) ? cleanAlsoAnchorIds(group, primaryId) : []);
  if (isBushSwitch(key)) return inGroup(['front_bushes_left', 'front_bushes_right']);
  if (isStreetTreeSwitch(key)) return inGroup(['front_yard_tree', 'side_yard_tree']);
  return [];
};

const pickDefaultAnchorId = (light: Light, ctx: PlacementContext): string => {
  const key = lightKey(light);

  if (isStripLikeLight(light)) {
    let preferred = 'roof_strip';
    if (/h6175/.test(key) || key.includes('garage')) preferred = 'garage_strip';
    else if (/h6176_2/.test(key) || key.includes('under')) preferred = 'underglow_strip';
    else if (/h6176_3/.test(key) || key.includes('backyard')) preferred = 'backyard_strip';
    else if (/h6176/.test(key) || key.includes('roof')) preferred = 'roof_strip';
    return firstFree(preferredFirst(preferred, STRIP_ANCHOR_ORDER), ctx) ?? preferred;
  }

  // The windows are not smart lights, so no light is ever placed on them automatically.
  // The yard lamp post holds a LIFX bulb ("Tall Lamp").
  if (/\btall\b|lamp[_ ]?post|\bpost\b/.test(key) && !ctx.taken.has('yard_lamp_post')) return 'yard_lamp_post';

  if (isSwitchLight(light)) {
    const ordinal = ctx.switchCount++;
    if (isBushSwitch(key)) return firstFree(preferredFirst('front_bushes_left', SWITCH_ANCHOR_ORDER), ctx) ?? 'front_bushes_left';
    if (isStreetTreeSwitch(key)) return firstFree(preferredFirst('front_yard_tree', SWITCH_ANCHOR_ORDER), ctx) ?? 'front_yard_tree';
    return firstFree(SWITCH_ANCHOR_ORDER, ctx, ordinal) ?? SWITCH_ANCHOR_ORDER[ordinal % SWITCH_ANCHOR_ORDER.length];
  }

  const free = firstFree(BULB_ANCHOR_ORDER, ctx);
  if (free) return free;
  return BULB_ANCHOR_ORDER[ctx.bulbCursor++ % BULB_ANCHOR_ORDER.length];
};

const clonePoints = (points?: Vec3[]): Vec3[] | undefined => points?.map(p => ({ ...p }));

export const buildPlacementForAnchor = (anchorId: string): Placement3d => {
  const a = getEffectiveAnchor(anchorId) ?? HOUSE_3D_ANCHORS[anchorId];
  return {
    anchorId: a.id,
    position3d: { ...a.position },
    fixtureMeshType: a.fixtureMeshType,
    stripPoints3d: clonePoints(a.stripPoints)
  };
};

/** Default straight 3 m strip centred on a custom position. */
export const buildDefaultStripAround = (center: Vec3, length = 3): Vec3[] => [
  { x: center.x - length / 2, y: center.y, z: center.z },
  { x: center.x + length / 2, y: center.y, z: center.z }
];

/**
 * Infer a sensible, non-overlapping default anchor for a light that has no `anchorId` /
 * `position3d`. Pure: callers decide whether to persist the result.
 */
export function assignDefault3dPlacement(light: Light, ctx: PlacementContext = createPlacementContext()): Placement3d {
  const anchorId = pickDefaultAnchorId(light, ctx);
  ctx.taken.add(anchorId);
  return buildPlacementForAnchor(anchorId);
}

const hasKnownAnchor = (light: Light): boolean => isKnownAnchorId(light.anchorId);

/**
 * Resolve where every light lives in 3D without mutating anything. User-chosen `anchorId` /
 * `position3d` always win; the rest get inferred defaults.
 */
export function resolveLightPlacements(lights: Light[]): ResolvedPlacement[] {
  // extra items a light drives are reserved too, so auto-placement never claims them
  const ctx = createPlacementContext([
    ...lights.filter(hasKnownAnchor).map(l => l.anchorId as string),
    ...lights.flatMap(l => cleanAlsoAnchorIds(l.alsoAnchorIds, l.anchorId))
  ]);

  return lights.map(light => {
    if (light.anchorId === HIDDEN_ANCHOR_ID) {
      return {
        lightId: light.id,
        anchorId: HIDDEN_ANCHOR_ID,
        fixtureMeshType: 'sconce' as const,
        position3d: { x: 0, y: 0, z: 0 },
        inferred: false
      };
    }

    if (light.anchorId === CUSTOM_ANCHOR_ID || (!light.anchorId && light.position3d)) {
      const position3d = light.position3d ?? { x: 0, y: 1.5, z: 4 };
      const fixtureMeshType = light.fixtureMeshType ?? (isStripLikeLight(light) ? 'strip' : 'sconce');
      return {
        lightId: light.id,
        anchorId: CUSTOM_ANCHOR_ID,
        fixtureMeshType,
        position3d,
        stripPoints3d: fixtureMeshType === 'strip'
          ? light.stripPoints3d ?? buildDefaultStripAround(position3d)
          : undefined,
        inferred: false
      };
    }

    if (hasKnownAnchor(light)) {
      const base = buildPlacementForAnchor(light.anchorId as string);
      return {
        lightId: light.id,
        ...base,
        position3d: presetPosition(base.anchorId, light.position3d) ?? base.position3d,
        inferred: false
      };
    }

    return { lightId: light.id, ...assignDefault3dPlacement(light, ctx), inferred: true };
  });
}

/** How many 3D segments a strip light is drawn with (shared by the scene and state producers). */
export const getSegmentCount3d = (light: Pick<Light, 'segmentCount' | 'hasSegments'>): number => {
  const raw = light.hasSegments && light.segmentCount ? light.segmentCount : DEFAULT_STRIP_SEGMENTS_3D;
  return Math.max(MIN_STRIP_SEGMENTS_3D, Math.min(MAX_STRIP_SEGMENTS_3D, Math.round(raw)));
};

export type GarageSide = 'left' | 'right';

const GARAGE_SIDE_KEY = 'audioanalyzer_house3d_garage_side';

export const loadGarageSide = (): GarageSide => {
  try {
    return localStorage.getItem(GARAGE_SIDE_KEY) === 'left' ? 'left' : 'right';
  } catch {
    return 'right';
  }
};

export const saveGarageSide = (side: GarageSide): void => {
  try {
    localStorage.setItem(GARAGE_SIDE_KEY, side);
  } catch {
    // storage unavailable: layout still works for this session
  }
};

/** Entity IDs from lights.yml, used by the kiosk when the designer has no saved lights. */
const DEFAULT_HOUSE_ENTITY_IDS = [
  'light.h6175',
  'light.h6176',
  'light.h6176_2',
  'light.h6176_3',
  'light.tall_lamp',
  'switch.switch_1',
  'switch.switch_2'
];

/** Minimal entity shape for building kiosk lights from a live HA / session entity list. */
export interface HaEntityRef {
  entity_id: string;
  name: string;
  type: string;
}

/**
 * Map Home Assistant light/switch entities onto the 3D house with auto-placed anchors.
 * Used by the Live House tab when the designer has no saved lights yet.
 */
export function lightsFromHaEntities(entities: HaEntityRef[]): Light[] {
  const ctx = createPlacementContext();
  return entities.map(entity => {
    const isSwitch = entity.type === 'switch' || entity.entity_id.startsWith('switch.');
    const key = `${entity.entity_id} ${entity.name}`.toLowerCase();
    const isStrip = /h617[56]/.test(key) || key.includes('strip');
    const light: Light = {
      id: entity.entity_id.replace(/\./g, '_'),
      name: entity.name || entity.entity_id,
      entityId: entity.entity_id,
      type: isSwitch ? LightType.GeenioSocket : isStrip ? LightType.GoveeStrip : LightType.LifxBulb,
      position: { x: 0, y: 0 },
      hasSegments: isStrip,
      segmentCount: isStrip ? DEFAULT_STRIP_SEGMENTS_3D : undefined,
      supportedEffects: []
    };
    const placement = assignDefault3dPlacement(light, ctx);
    light.anchorId = placement.anchorId;
    light.position3d = placement.position3d;
    light.fixtureMeshType = placement.fixtureMeshType;
    if (placement.stripPoints3d) light.stripPoints3d = placement.stripPoints3d;
    const also = defaultAlsoAnchorIds(light, placement.anchorId);
    if (also.length > 0) {
      light.alsoAnchorIds = also;
      for (const id of also) ctx.taken.add(id);
    }
    return light;
  });
}

export const buildDefaultHouseLights = (): Light[] =>
  DEFAULT_HOUSE_ENTITY_IDS.map(entityId => {
    const objectId = entityId.split('.')[1];
    const isSwitch = entityId.startsWith('switch.');
    const isStrip = /h617[56]/.test(entityId);
    const light: Light = {
      id: `default_${objectId}`,
      name: objectId.replace(/_/g, ' '),
      entityId,
      type: isSwitch ? LightType.GeenioSocket : isStrip ? LightType.GoveeStrip : LightType.LifxBulb,
      position: { x: 0, y: 0 },
      hasSegments: isStrip,
      segmentCount: isStrip ? DEFAULT_STRIP_SEGMENTS_3D : undefined
    };
    // the two plug sockets each run a pair of items
    if (isSwitch) {
      const primary = isBushSwitch(lightKey(light)) ? 'front_bushes_left' : 'front_yard_tree';
      light.anchorId = primary;
      const also = defaultAlsoAnchorIds(light, primary);
      if (also.length > 0) light.alsoAnchorIds = also;
    }
    return light;
  });

/** Form model shared by the Add Light / Edit Light dialogs and the selected-light panel. */
export interface Placement3dForm {
  fixtureMeshType: FixtureMeshType | '';
  anchorId: string; // '' = automatic
  x: number | null;
  y: number | null;
  z: number | null;
  /** Extra 3D items driven by the same light (one plug, several trees). */
  alsoAnchorIds: string[];
}

export const MAX_ALSO_ANCHORS = 12;

/** Known, de-duplicated extra anchor ids (never the primary one or a custom point). */
export const cleanAlsoAnchorIds = (value: unknown, primaryId?: string): string[] => {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const id of value) {
    if (typeof id !== 'string' || id === primaryId || id === CUSTOM_ANCHOR_ID || out.includes(id)) continue;
    if (!isKnownAnchorId(id)) continue;
    out.push(id);
    if (out.length >= MAX_ALSO_ANCHORS) break;
  }
  return out;
};

export const emptyPlacement3dForm = (): Placement3dForm => ({
  fixtureMeshType: '',
  anchorId: '',
  x: null,
  y: null,
  z: null,
  alsoAnchorIds: []
});

export const placement3dFormFromLight = (light: Light): Placement3dForm => ({
  fixtureMeshType: light.fixtureMeshType ?? '',
  anchorId: light.anchorId ?? '',
  x: light.position3d?.x ?? null,
  y: light.position3d?.y ?? null,
  z: light.position3d?.z ?? null,
  alsoAnchorIds: cleanAlsoAnchorIds(light.alsoAnchorIds, light.anchorId)
});

const finiteOr = (value: number | null, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback;

/**
 * Convert the form into Light fields. Returns undefined fields for "Auto" so the default
 * placement inference can fill them in later.
 */
export const placement3dFormToLightFields = (
  form: Placement3dForm,
  existing?: Pick<Light, 'stripPoints3d' | 'position3d'>
): Pick<Light, 'anchorId' | 'position3d' | 'fixtureMeshType' | 'stripPoints3d' | 'alsoAnchorIds'> => {
  if (form.anchorId === HIDDEN_ANCHOR_ID) {
    return { anchorId: HIDDEN_ANCHOR_ID, position3d: undefined, fixtureMeshType: undefined, stripPoints3d: undefined, alsoAnchorIds: undefined };
  }
  const fields = primaryPlacementFields(form, existing);
  // an empty list means "none, on purpose" (undefined would let the built-in grouping apply)
  return { ...fields, alsoAnchorIds: cleanAlsoAnchorIds(form.alsoAnchorIds, fields.anchorId) };
};

const primaryPlacementFields = (
  form: Placement3dForm,
  existing?: Pick<Light, 'stripPoints3d' | 'position3d'>
): Pick<Light, 'anchorId' | 'position3d' | 'fixtureMeshType' | 'stripPoints3d'> => {
  if (!form.anchorId) {
    return { anchorId: undefined, position3d: undefined, fixtureMeshType: form.fixtureMeshType || undefined, stripPoints3d: undefined };
  }

  const preset = getEffectiveAnchor(form.anchorId);
  if (preset) {
    return {
      anchorId: preset.id,
      position3d: {
        x: finiteOr(form.x, preset.position.x),
        y: finiteOr(form.y, preset.position.y),
        z: finiteOr(form.z, preset.position.z)
      },
      fixtureMeshType: preset.fixtureMeshType,
      stripPoints3d: clonePoints(preset.stripPoints)
    };
  }

  const position3d = { x: finiteOr(form.x, 0), y: finiteOr(form.y, 1.5), z: finiteOr(form.z, 4) };
  const fixtureMeshType = form.fixtureMeshType || 'sconce';
  const unchanged =
    existing?.position3d &&
    existing.position3d.x === position3d.x &&
    existing.position3d.y === position3d.y &&
    existing.position3d.z === position3d.z;
  return {
    anchorId: CUSTOM_ANCHOR_ID,
    position3d,
    fixtureMeshType,
    stripPoints3d: fixtureMeshType === 'strip'
      ? (unchanged && existing?.stripPoints3d) || buildDefaultStripAround(position3d)
      : undefined
  };
};
