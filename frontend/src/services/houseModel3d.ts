/**
 * Three.js scene for the interactive house preview: a two-story split-level wing (brick lower
 * level, beige lap-siding upper story cantilevered over it, charcoal hip roof) on the left and a
 * single-story brick garage + entry wing with one 16 ft door on the right, as seen from the street.
 *
 * `HouseScene3D` owns the renderer, camera, controls, procedural house, fixtures and the
 * render loop, and disposes every GPU resource in `dispose()`.
 * Data/placement logic lives in `houseAnchors3d.ts` (three-free) and is re-exported here.
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { Light } from '../types/models';
import {
  CUSTOM_ANCHOR_ID,
  DEFAULT_STRIP_SEGMENTS_3D,
  HOUSE_3D_ANCHORS,
  HOUSE_DIMENSIONS,
  buildDefaultStripAround,
  cleanAlsoAnchorIds,
  cleanAssetLabel,
  clearAllAnchorOverrides,
  clearAnchorOverride,
  clearUserAssets,
  duplicateAsUserAsset,
  getAnchorOverride,
  getEffectiveAnchorList,
  getSegmentCount3d,
  loadAnchorOverrides,
  loadUserAssets,
  reloadAnchorOverrides,
  reloadUserAssets,
  removeUserAsset,
  resolveLightPlacements,
  setAnchorOverride,
  spawnUserAsset,
  updateUserAsset,
  type GarageSide,
  type House3dAssetKind,
  type House3dAnchor,
  type Light3dState,
  type Light3dStates,
  type RGB,
  type Vec3
} from './houseAnchors3d';
import type { FixtureMeshType } from '../types/models';

export * from './houseAnchors3d';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type CameraPresetId = 'street' | 'garage' | 'entry' | 'backyard' | 'topdown';

export interface CameraPreset {
  id: CameraPresetId;
  label: string;
  /** Baseline ("garage on the right") coordinates; x is mirrored automatically. */
  position: Vec3;
  target: Vec3;
}

export const CAMERA_PRESETS: CameraPreset[] = [
  { id: 'street', label: 'Street View', position: { x: 1.2, y: 4.6, z: 25 }, target: { x: 0.8, y: 2.7, z: -1 } },
  { id: 'garage', label: 'Garage', position: { x: 6.4, y: 3.0, z: 13.5 }, target: { x: 5.8, y: 1.4, z: -0.4 } },
  { id: 'entry', label: 'Entry & Lamp Post', position: { x: 5.2, y: 2.5, z: 8.5 }, target: { x: 0.9, y: 1.5, z: -0.9 } },
  { id: 'backyard', label: 'Backyard', position: { x: 2.5, y: 5.4, z: -26 }, target: { x: 1.5, y: 2.2, z: -7 } },
  { id: 'topdown', label: 'Top-Down', position: { x: 0.8, y: 42, z: 3.5 }, target: { x: 0.8, y: 0, z: 2.5 } }
];

export interface HousePick {
  fixtureId: string;
  anchorId: string;
  label: string;
  lightIds: string[];
}

export interface HouseHover {
  label: string;
  /**
   * The lights placed on the hovered fixture plus the lights that also drive it (`alsoAnchorIds`; empty for a bare
   * anchor), so the page can say which are not in the show.
   */
  lightIds: string[];
  clientX: number;
  clientY: number;
}

/** The fixture being moved/resized in ✋ Move / Adjust mode. */
export interface HouseEditSelection {
  fixtureId: string;
  label: string;
  fixtureMeshType: FixtureMeshType;
  custom: boolean;
  resizable: boolean;
  /** Selected strip waypoint, or null when no point is picked. */
  pointIndex: number | null;
  pointCount: number;
  overridden: boolean;
  /** Spawned from ➕ Add Asset (can be renamed / deleted). */
  userAdded: boolean;
}

/** New geometry for the lights on a moved fixture, so saved lights stay in sync. */
export interface HouseAdjustment {
  anchorId: string;
  lightIds: string[];
  position3d?: Vec3;
  stripPoints3d?: Vec3[];
}

/** Procedural house mesh style selected by a bundled house pack. */
export type MeshProfileId =
  | 'split_level'
  | 'ranch'
  | 'ranch_2car'
  | 'two_story_box'
  | 'cape_cod'
  | 'craftsman';

export interface HouseScene3DOptions {
  garageSide: GarageSide;
  /** Procedural mesh builder; defaults to the original split-level house. */
  meshProfile?: MeshProfileId;
  pickEnabled?: boolean;
  onPick?: (pick: HousePick) => void;
  onHover?: (hover: HouseHover | null) => void;
  onEditSelection?: (selection: HouseEditSelection | null) => void;
  onAdjust?: (adjustment: HouseAdjustment) => void;
  /** A user-added asset was deleted; lights placed on it should go back to auto placement. */
  onAssetRemoved?: (anchorId: string) => void;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const tmpColor = new THREE.Color();
const rgbToColor = (rgb: RGB, target: THREE.Color = tmpColor): THREE.Color =>
  target.setRGB(rgb.r / 255, rgb.g / 255, rgb.b / 255, THREE.SRGBColorSpace);

const clamp01 = (v: number): number => Math.max(0, Math.min(1, v));

const mulberry32 = (seed: number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const vec = (p: Vec3): THREE.Vector3 => new THREE.Vector3(p.x, p.y, p.z);

const stripCentroid = (points: Vec3[]): THREE.Vector3 => {
  const c = new THREE.Vector3();
  for (const p of points) c.add(vec(p));
  return points.length > 0 ? c.divideScalar(points.length) : c;
};

/** Dispose geometry, materials and textures under `root`, except shared resources in `skip`. */
export const disposeObject3D = (root: THREE.Object3D, skip?: ReadonlySet<THREE.Material | THREE.Texture>): void => {
  root.traverse(obj => {
    const mesh = obj as THREE.Mesh & { geometry?: THREE.BufferGeometry; material?: THREE.Material | THREE.Material[] };
    mesh.geometry?.dispose();
    const materials = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
    for (const material of materials) {
      if (skip?.has(material)) continue;
      for (const value of Object.values(material)) {
        if (value instanceof THREE.Texture && !skip?.has(value)) value.dispose();
      }
      material.dispose();
    }
    const instanced = obj as THREE.InstancedMesh;
    if (instanced.isInstancedMesh) instanced.dispose();
  });
};

const createGlowTexture = (): THREE.CanvasTexture => {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const g = canvas.getContext('2d');
  if (g) {
    const grad = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    grad.addColorStop(0, 'rgba(255,255,255,1)');
    grad.addColorStop(0.25, 'rgba(255,255,255,0.55)');
    grad.addColorStop(0.6, 'rgba(255,255,255,0.12)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, size, size);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
};

const createNoiseTexture = (): THREE.CanvasTexture => {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const g = canvas.getContext('2d');
  if (g) {
    // neutral speckle; the ground material's colour tints it to dormant winter grass
    const rand = mulberry32(7);
    g.fillStyle = '#d4d4d4';
    g.fillRect(0, 0, size, size);
    for (let i = 0; i < 3200; i++) {
      const v = 150 + Math.floor(rand() * 105);
      g.fillStyle = `rgba(${v},${v},${v},${0.3 + rand() * 0.45})`;
      g.fillRect(rand() * size, rand() * size, 1 + rand() * 2, 1 + rand() * 3);
    }
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(60, 60);
  return texture;
};

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

interface FixtureRenderState {
  color: RGB;
  level: number; // 0-1
  segmentColors?: RGB[];
}

interface FixtureView {
  id: string;
  anchor: House3dAnchor;
  root: THREE.Group;
  pickables: THREE.Object3D[];
  lightIds: string[];
  setState(state: FixtureRenderState | null): void;
  tick(time: number): void;
  setSegmentCount?(count: number): void;
  /** Strip polyline in fixture-root space. */
  getPoints?(): Vec3[];
  setPoints?(points: Vec3[]): void;
}

interface BuildContext {
  glow: THREE.Texture;
  iron: THREE.MeshStandardMaterial;
  rand: () => number;
}

interface Emitter {
  sprite: THREE.Sprite | null;
  light: THREE.PointLight;
  set(color: THREE.Color | null, level: number): void;
}

const createEmitter = (
  ctx: BuildContext,
  parent: THREE.Object3D,
  position: THREE.Vector3,
  opts: { spriteScale?: number; lightMax: number; distance: number; decay?: number; spriteOpacity?: number }
): Emitter => {
  const light = new THREE.PointLight(0xffffff, 0, opts.distance, opts.decay ?? 1.6);
  light.position.copy(position);
  parent.add(light);

  let sprite: THREE.Sprite | null = null;
  if (opts.spriteScale) {
    sprite = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: ctx.glow,
        color: 0xffffff,
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        fog: false,
        opacity: 0
      })
    );
    sprite.scale.setScalar(opts.spriteScale);
    sprite.position.copy(position);
    sprite.visible = false;
    parent.add(sprite);
  }

  return {
    sprite,
    light,
    set(color, level) {
      if (!color || level <= 0.001) {
        light.intensity = 0;
        if (sprite) sprite.visible = false;
        return;
      }
      light.color.copy(color);
      light.intensity = level * opts.lightMax;
      if (sprite) {
        sprite.visible = true;
        (sprite.material as THREE.SpriteMaterial).color.copy(color);
        (sprite.material as THREE.SpriteMaterial).opacity = clamp01(level) * (opts.spriteOpacity ?? 0.85);
      }
    }
  };
};

const mark = (object: THREE.Object3D, fixtureId: string, pickables: THREE.Object3D[]): void => {
  object.userData.fixtureId = fixtureId;
  pickables.push(object);
};

const shadow = <T extends THREE.Mesh | THREE.InstancedMesh>(mesh: T, cast = true, receive = true): T => {
  mesh.castShadow = cast;
  mesh.receiveShadow = receive;
  return mesh;
};

const buildSconce = (ctx: BuildContext, anchor: House3dAnchor, id: string): FixtureView => {
  const root = new THREE.Group();
  const pickables: THREE.Object3D[] = [];
  const plate = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.34, 0.03), ctx.iron);
  plate.position.z = 0.015;
  // frosted lantern glass around a visible smart bulb, so an unlit sconce still reads as a bulb fixture
  const glassMat = new THREE.MeshStandardMaterial({
    color: 0x2a3038,
    emissive: 0x000000,
    roughness: 0.25,
    metalness: 0.1,
    transparent: true,
    opacity: 0.55,
    depthWrite: false
  });
  const glass = new THREE.Mesh(new THREE.BoxGeometry(0.15, 0.26, 0.15), glassMat);
  glass.position.set(0, 0, 0.11);
  const bulbMat = new THREE.MeshStandardMaterial({ color: 0xb9bcc2, emissive: 0x20232a, emissiveIntensity: 0.6, roughness: 0.4 });
  const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.048, 14, 10), bulbMat);
  bulb.position.set(0, -0.015, 0.11);
  const socket = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.025, 0.05, 8), ctx.iron);
  socket.position.set(0, -0.085, 0.11);
  const cap = new THREE.Mesh(new THREE.ConeGeometry(0.13, 0.1, 4), ctx.iron);
  cap.rotation.y = Math.PI / 4;
  cap.position.set(0, 0.18, 0.11);
  const base = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.04, 0.12), ctx.iron);
  base.position.set(0, -0.15, 0.11);
  root.add(plate, glass, bulb, socket, cap, base);
  mark(glass, id, pickables);
  mark(bulb, id, pickables);
  mark(cap, id, pickables);

  const emitter = createEmitter(ctx, root, new THREE.Vector3(0, 0, 0.45), {
    spriteScale: 1.1,
    lightMax: 7,
    distance: 9,
    spriteOpacity: 0.8
  });

  return {
    id,
    anchor,
    root,
    pickables,
    lightIds: [],
    setState(state) {
      if (!state || state.level <= 0.001) {
        glassMat.emissive.setRGB(0, 0, 0);
        glassMat.emissiveIntensity = 1;
        bulbMat.color.setHex(0xb9bcc2);
        bulbMat.emissive.setHex(0x20232a);
        bulbMat.emissiveIntensity = 0.6;
        emitter.set(null, 0);
        return;
      }
      const color = rgbToColor(state.color, new THREE.Color());
      glassMat.emissive.copy(color);
      glassMat.emissiveIntensity = 0.35 + state.level * 0.9;
      bulbMat.color.copy(color);
      bulbMat.emissive.copy(color);
      bulbMat.emissiveIntensity = 1.2 + state.level * 2.2;
      emitter.set(color, state.level);
    },
    tick() {}
  };
};

const buildFlood = (ctx: BuildContext, anchor: House3dAnchor, id: string): FixtureView => {
  const root = new THREE.Group();
  const pickables: THREE.Object3D[] = [];
  const body = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.2, 0.16), ctx.iron);
  const lensMat = new THREE.MeshStandardMaterial({ color: 0x20242c, emissive: 0x000000, roughness: 0.2 });
  const lens = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.16, 0.02), lensMat);
  lens.position.z = 0.09;
  root.add(body, lens);
  mark(body, id, pickables);
  mark(lens, id, pickables);
  const emitter = createEmitter(ctx, root, new THREE.Vector3(0, 0, 0.8), {
    spriteScale: 1.6,
    lightMax: 12,
    distance: 14,
    spriteOpacity: 0.75
  });
  return {
    id,
    anchor,
    root,
    pickables,
    lightIds: [],
    setState(state) {
      if (!state || state.level <= 0.001) {
        lensMat.emissive.setRGB(0, 0, 0);
        emitter.set(null, 0);
        return;
      }
      const color = rgbToColor(state.color, new THREE.Color());
      lensMat.emissive.copy(color);
      lensMat.emissiveIntensity = 0.8 + state.level * 2;
      emitter.set(color, state.level);
    },
    tick() {}
  };
};

const buildLampPost = (ctx: BuildContext, anchor: House3dAnchor, id: string): FixtureView => {
  const root = new THREE.Group();
  const pickables: THREE.Object3D[] = [];
  const base = shadow(new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.18, 0.4, 12), ctx.iron));
  base.position.y = 0.2;
  const post = shadow(new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.06, 2.2, 10), ctx.iron));
  post.position.y = 1.3;
  const collar = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.1, 0.1, 12), ctx.iron);
  collar.position.y = 2.35;
  const glassMat = new THREE.MeshStandardMaterial({ color: 0x242830, emissive: 0x000000, roughness: 0.2 });
  const glass = new THREE.Mesh(new THREE.BoxGeometry(0.26, 0.38, 0.26), glassMat);
  glass.position.y = 2.6;
  const cap = new THREE.Mesh(new THREE.ConeGeometry(0.24, 0.2, 4), ctx.iron);
  cap.rotation.y = Math.PI / 4;
  cap.position.y = 2.88;
  const finial = new THREE.Mesh(new THREE.SphereGeometry(0.04, 8, 8), ctx.iron);
  finial.position.y = 3.0;
  root.add(base, post, collar, glass, cap, finial);
  mark(post, id, pickables);
  mark(glass, id, pickables);
  mark(cap, id, pickables);

  const poolMat = new THREE.MeshBasicMaterial({
    map: ctx.glow,
    color: 0xffffff,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    opacity: 0,
    fog: false
  });
  const pool = new THREE.Mesh(new THREE.CircleGeometry(3.6, 40), poolMat);
  pool.rotation.x = -Math.PI / 2;
  pool.position.y = 0.075;
  pool.visible = false;
  root.add(pool);

  const emitter = createEmitter(ctx, root, new THREE.Vector3(0, 2.55, 0.1), {
    spriteScale: 1.8,
    lightMax: 22,
    distance: 14,
    decay: 1.7,
    spriteOpacity: 0.85
  });

  return {
    id,
    anchor,
    root,
    pickables,
    lightIds: [],
    setState(state) {
      if (!state || state.level <= 0.001) {
        glassMat.emissive.setRGB(0, 0, 0);
        pool.visible = false;
        emitter.set(null, 0);
        return;
      }
      const color = rgbToColor(state.color, new THREE.Color());
      glassMat.emissive.copy(color);
      glassMat.emissiveIntensity = 0.8 + state.level * 2;
      poolMat.color.copy(color);
      poolMat.opacity = 0.5 * clamp01(state.level);
      pool.visible = true;
      emitter.set(color, state.level);
    },
    tick() {}
  };
};

const buildWindow = (ctx: BuildContext, anchor: House3dAnchor, id: string): FixtureView => {
  const root = new THREE.Group();
  const pickables: THREE.Object3D[] = [];
  const width = 1.1;
  const height = 0.95;
  const trimMat = new THREE.MeshStandardMaterial({ color: 0x2a2c31, roughness: 0.7 });
  const glassMat = new THREE.MeshStandardMaterial({ color: 0x0c1424, emissive: 0x000000, roughness: 0.15, metalness: 0.2 });
  const glass = new THREE.Mesh(new THREE.PlaneGeometry(width, height), glassMat);
  glass.position.z = 0.015;
  root.add(glass);
  mark(glass, id, pickables);
  const t = 0.07;
  const frames: Array<[number, number, number, number]> = [
    [width + t * 2, t, 0, height / 2 + t / 2],
    [width + t * 2, t, 0, -height / 2 - t / 2],
    [t, height, -width / 2 - t / 2, 0],
    [t, height, width / 2 + t / 2, 0],
    [0.04, height, 0, 0]
  ];
  for (const [w, h, x, y] of frames) {
    const bar = new THREE.Mesh(new THREE.BoxGeometry(w, h, 0.06), trimMat);
    bar.position.set(x, y, 0.03);
    root.add(bar);
  }
  const emitter = createEmitter(ctx, root, new THREE.Vector3(0, 0, 0.9), {
    spriteScale: 3.4,
    lightMax: 6,
    distance: 8,
    spriteOpacity: 0.45
  });
  return {
    id,
    anchor,
    root,
    pickables,
    lightIds: [],
    setState(state) {
      if (!state || state.level <= 0.001) {
        glassMat.emissive.setRGB(0, 0, 0);
        emitter.set(null, 0);
        return;
      }
      const color = rgbToColor(state.color, new THREE.Color());
      glassMat.emissive.copy(color);
      glassMat.emissiveIntensity = 0.5 + state.level * 1.4;
      emitter.set(color, state.level);
    },
    tick() {}
  };
};

const makeMiniLightPoints = (
  ctx: BuildContext,
  positions: Float32Array,
  size: number
): { points: THREE.Points; colors: Float32Array; count: number } => {
  const count = positions.length / 3;
  const colors = new Float32Array(count * 3);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  const material = new THREE.PointsMaterial({
    size,
    map: ctx.glow,
    vertexColors: true,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    sizeAttenuation: true
  });
  const points = new THREE.Points(geometry, material);
  points.frustumCulled = false;
  return { points, colors, count };
};

/** Shared twinkling behaviour for the bush and tree mini-light clusters. */
const createTwinkler = (
  points: THREE.Points,
  colors: Float32Array,
  count: number,
  phase: Float32Array
) => {
  const base = new THREE.Color();
  let level = 0;
  let active = false;
  const write = (time: number) => {
    for (let i = 0; i < count; i++) {
      const twinkle = 0.6 + 0.4 * Math.sin(time * 3.2 + phase[i]);
      const k = level * twinkle;
      colors[i * 3] = base.r * k;
      colors[i * 3 + 1] = base.g * k;
      colors[i * 3 + 2] = base.b * k;
    }
    (points.geometry.getAttribute('color') as THREE.BufferAttribute).needsUpdate = true;
  };
  return {
    set(color: THREE.Color | null, nextLevel: number, time: number) {
      active = !!color && nextLevel > 0.001;
      level = active ? nextLevel * 1.6 : 0;
      if (color) base.copy(color);
      write(time);
    },
    tick(time: number) {
      if (active) write(time);
    }
  };
};

const buildBush = (ctx: BuildContext, anchor: House3dAnchor, id: string): FixtureView => {
  const root = new THREE.Group();
  const pickables: THREE.Object3D[] = [];
  const scale = anchor.size ?? 1;
  const leafMat = new THREE.MeshStandardMaterial({ color: 0x3b3a26, roughness: 0.95 });
  const blobs: Array<[number, number, number, number, number, number]> = [
    [0, 0.45, 0, 0.62, 0.48, 0.55],
    [-0.5, 0.36, 0.08, 0.45, 0.38, 0.45],
    [0.5, 0.36, 0.05, 0.45, 0.38, 0.45],
    [0.05, 0.5, 0.22, 0.4, 0.34, 0.4]
  ];
  const blobGeo = new THREE.SphereGeometry(1, 14, 10);
  for (const [x, y, z, sx, sy, sz] of blobs) {
    const blob = shadow(new THREE.Mesh(blobGeo, leafMat));
    blob.position.set(x, y, z);
    blob.scale.set(sx, sy, sz);
    root.add(blob);
    mark(blob, id, pickables);
  }
  root.scale.setScalar(scale);

  const rand = mulberry32(anchor.id.length * 131 + 17);
  const count = 70;
  const positions = new Float32Array(count * 3);
  const phase = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const blob = blobs[Math.floor(rand() * blobs.length)];
    const theta = rand() * Math.PI * 2;
    const phi = Math.acos(rand() * 1.3 - 0.3);
    positions[i * 3] = blob[0] + Math.sin(phi) * Math.cos(theta) * blob[3] * 1.04;
    positions[i * 3 + 1] = blob[1] + Math.cos(phi) * blob[4] * 1.04;
    positions[i * 3 + 2] = blob[2] + Math.sin(phi) * Math.sin(theta) * blob[5] * 1.04;
    phase[i] = rand() * Math.PI * 2;
  }
  const mini = makeMiniLightPoints(ctx, positions, 0.14);
  root.add(mini.points);
  const twinkler = createTwinkler(mini.points, mini.colors, mini.count, phase);
  const emitter = createEmitter(ctx, root, new THREE.Vector3(0, 0.7, 0.9), {
    lightMax: 6,
    distance: 7
  });
  let clock = 0;

  return {
    id,
    anchor,
    root,
    pickables,
    lightIds: [],
    setState(state) {
      if (!state || state.level <= 0.001) {
        twinkler.set(null, 0, clock);
        emitter.set(null, 0);
        return;
      }
      const color = rgbToColor(state.color, new THREE.Color());
      twinkler.set(color, state.level, clock);
      emitter.set(color, state.level);
    },
    tick(time) {
      clock = time;
      twinkler.tick(time);
    }
  };
};

const buildTreeBody = (height: number, radius: number): THREE.Group => {
  const group = new THREE.Group();
  const trunkMat = new THREE.MeshStandardMaterial({ color: 0x4a3426, roughness: 1 });
  const trunk = shadow(new THREE.Mesh(new THREE.CylinderGeometry(0.1 * (radius / 1.5), 0.17 * (radius / 1.5), height * 0.22, 8), trunkMat));
  trunk.position.y = height * 0.11;
  group.add(trunk);
  return group;
};

interface Branch {
  start: THREE.Vector3;
  end: THREE.Vector3;
  radius: number;
  depth: number;
}

/** Bare winter crown: trunk, a leader and spreading limbs that fork twice into twigs. */
const growBranches = (height: number, rand: () => number): Branch[] => {
  const up = new THREE.Vector3(0, 1, 0);
  const trunkTop = new THREE.Vector3(0, height * 0.34, 0);
  const trunkRadius = Math.max(0.1, height * 0.022);
  const branches: Branch[] = [{ start: new THREE.Vector3(), end: trunkTop, radius: trunkRadius, depth: 0 }];

  const grow = (start: THREE.Vector3, dir: THREE.Vector3, length: number, radius: number, depth: number) => {
    const end = start.clone().addScaledVector(dir, length);
    branches.push({ start, end, radius, depth });
    if (depth >= 3) return;
    for (let i = 0; i < 3; i++) {
      const at = start.clone().lerp(end, 0.55 + rand() * 0.45);
      const jitter = new THREE.Vector3(rand() - 0.5, rand() - 0.5, rand() - 0.5).multiplyScalar(1.4);
      const childDir = dir.clone().add(jitter).addScaledVector(up, 0.3).normalize();
      grow(at, childDir, length * (0.55 + rand() * 0.15), radius * 0.5, depth + 1);
    }
  };

  const limbs = 5;
  for (let i = 0; i < limbs; i++) {
    const azimuth = (i / limbs) * Math.PI * 2 + rand() * 0.6;
    const elevation = 0.6 + rand() * 0.45;
    const dir = new THREE.Vector3(Math.cos(elevation) * Math.cos(azimuth), Math.sin(elevation), Math.cos(elevation) * Math.sin(azimuth));
    const start = new THREE.Vector3(0, height * (0.27 + rand() * 0.07), 0);
    grow(start, dir, height * (0.3 + rand() * 0.06), trunkRadius * 0.48, 1);
  }
  const leader = new THREE.Vector3((rand() - 0.5) * 0.2, 1, (rand() - 0.5) * 0.2).normalize();
  grow(trunkTop.clone(), leader, height * 0.3, trunkRadius * 0.6, 1);
  return branches;
};

const buildDeciduousTree = (ctx: BuildContext, anchor: House3dAnchor, id: string): FixtureView => {
  const root = new THREE.Group();
  const pickables: THREE.Object3D[] = [];
  const height = anchor.size ?? 8;
  const rand = mulberry32(anchor.id.length * 613 + Math.round(height * 10));
  const branches = growBranches(height, rand);

  const barkMat = new THREE.MeshStandardMaterial({ color: 0x4a3f36, roughness: 1 });
  const limbGeo = new THREE.CylinderGeometry(0.62, 1, 1, 6, 1);
  limbGeo.translate(0, 0.5, 0);
  const wood = shadow(new THREE.InstancedMesh(limbGeo, barkMat, branches.length));
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const s = new THREE.Vector3();
  const up = new THREE.Vector3(0, 1, 0);
  const dir = new THREE.Vector3();
  branches.forEach((branch, i) => {
    dir.subVectors(branch.end, branch.start);
    const length = Math.max(0.01, dir.length());
    q.setFromUnitVectors(up, dir.normalize());
    s.set(branch.radius, length, branch.radius);
    m.compose(branch.start, q, s);
    wood.setMatrixAt(i, m);
  });
  wood.instanceMatrix.needsUpdate = true;
  wood.computeBoundingSphere();
  root.add(wood);
  mark(wood, id, pickables);

  const lit = branches.filter(b => b.depth >= 1);
  const count = 260;
  const positions = new Float32Array(count * 3);
  const phase = new Float32Array(count);
  const p = new THREE.Vector3();
  for (let i = 0; i < count; i++) {
    const branch = lit[Math.floor(rand() * lit.length)];
    p.lerpVectors(branch.start, branch.end, 0.15 + rand() * 0.85);
    positions[i * 3] = p.x + (rand() - 0.5) * 0.08;
    positions[i * 3 + 1] = p.y + (rand() - 0.5) * 0.08;
    positions[i * 3 + 2] = p.z + (rand() - 0.5) * 0.08;
    phase[i] = rand() * Math.PI * 2;
  }
  const mini = makeMiniLightPoints(ctx, positions, 0.15);
  root.add(mini.points);
  const twinkler = createTwinkler(mini.points, mini.colors, mini.count, phase);
  const emitter = createEmitter(ctx, root, new THREE.Vector3(0, height * 0.6, height * 0.15), {
    spriteScale: height * 0.75,
    lightMax: 12,
    distance: height * 1.6,
    spriteOpacity: 0.18
  });
  let clock = 0;

  return {
    id,
    anchor,
    root,
    pickables,
    lightIds: [],
    setState(state) {
      if (!state || state.level <= 0.001) {
        twinkler.set(null, 0, clock);
        emitter.set(null, 0);
        return;
      }
      const color = rgbToColor(state.color, new THREE.Color());
      twinkler.set(color, state.level, clock);
      emitter.set(color, state.level);
    },
    tick(time) {
      clock = time;
      twinkler.tick(time);
    }
  };
};

const buildTree = (ctx: BuildContext, anchor: House3dAnchor, id: string): FixtureView => {
  if (anchor.variant === 'deciduous') return buildDeciduousTree(ctx, anchor, id);
  const root = new THREE.Group();
  const pickables: THREE.Object3D[] = [];
  const height = anchor.size ?? 4.6;
  const radius = height * 0.3;
  root.add(buildTreeBody(height, radius));

  const canopyMat = new THREE.MeshStandardMaterial({ color: 0x1b4d2e, roughness: 0.92, emissive: 0x000000 });
  const tiers = 4;
  for (let i = 0; i < tiers; i++) {
    const t = i / tiers;
    const tierHeight = height * 0.4;
    const tierRadius = radius * (1 - t * 0.68);
    const cone = shadow(new THREE.Mesh(new THREE.ConeGeometry(tierRadius, tierHeight, 14), canopyMat));
    cone.position.y = height * 0.18 + height * 0.2 * i + tierHeight / 2 - 0.1;
    root.add(cone);
    mark(cone, id, pickables);
  }
  const starMat = new THREE.MeshStandardMaterial({ color: 0xffd36a, emissive: 0x000000, roughness: 0.4 });
  const star = new THREE.Mesh(new THREE.OctahedronGeometry(radius * 0.14, 0), starMat);
  star.position.y = height + radius * 0.05;
  root.add(star);

  const count = 130;
  const positions = new Float32Array(count * 3);
  const phase = new Float32Array(count);
  const rand = mulberry32(anchor.id.length * 977 + 3);
  const bottom = height * 0.2;
  const top = height * 0.96;
  for (let i = 0; i < count; i++) {
    const t = i / (count - 1);
    const angle = t * Math.PI * 2 * 7;
    const r = radius * (1 - t) * 1.0 + 0.05;
    positions[i * 3] = Math.cos(angle) * r * 1.03;
    positions[i * 3 + 1] = bottom + t * (top - bottom) - 0.15;
    positions[i * 3 + 2] = Math.sin(angle) * r * 1.03;
    phase[i] = rand() * Math.PI * 2;
  }
  const mini = makeMiniLightPoints(ctx, positions, 0.17);
  root.add(mini.points);
  const twinkler = createTwinkler(mini.points, mini.colors, mini.count, phase);
  const emitter = createEmitter(ctx, root, new THREE.Vector3(0, height * 0.5, radius * 0.9), {
    spriteScale: radius * 3,
    lightMax: 11,
    distance: 11,
    spriteOpacity: 0.28
  });
  let clock = 0;

  return {
    id,
    anchor,
    root,
    pickables,
    lightIds: [],
    setState(state) {
      if (!state || state.level <= 0.001) {
        canopyMat.emissive.setRGB(0, 0, 0);
        starMat.emissive.setRGB(0, 0, 0);
        twinkler.set(null, 0, clock);
        emitter.set(null, 0);
        return;
      }
      const color = rgbToColor(state.color, new THREE.Color());
      canopyMat.emissive.copy(color).multiplyScalar(0.12 * state.level);
      starMat.emissive.copy(color);
      starMat.emissiveIntensity = 0.5 + state.level * 1.5;
      twinkler.set(color, state.level, clock);
      emitter.set(color, state.level);
    },
    tick(time) {
      clock = time;
      twinkler.tick(time);
    }
  };
};

const UP = new THREE.Vector3(0, 1, 0);

/** A tapered cylinder spanning two points (legs, antlers, twig arms). */
const cylinderBetween = (
  start: THREE.Vector3,
  end: THREE.Vector3,
  radius: number,
  material: THREE.Material,
  radialSegments = 6
): THREE.Mesh => {
  const dir = end.clone().sub(start);
  const length = Math.max(0.001, dir.length());
  const mesh = new THREE.Mesh(new THREE.CylinderGeometry(radius * 0.75, radius, length, radialSegments, 1), material);
  mesh.position.copy(start).addScaledVector(dir, 0.5);
  mesh.quaternion.setFromUnitVectors(UP, dir.normalize());
  return mesh;
};

/** Random points on an ellipsoid surface (mini lights wrapped around a body part). */
const sampleEllipsoid = (
  out: number[],
  center: THREE.Vector3,
  radii: THREE.Vector3,
  count: number,
  rand: () => number,
  minCosPhi = -1
): void => {
  for (let i = 0; i < count; i++) {
    const theta = rand() * Math.PI * 2;
    const cosPhi = minCosPhi + rand() * (1 - minCosPhi);
    const sinPhi = Math.sqrt(1 - cosPhi * cosPhi);
    out.push(
      center.x + sinPhi * Math.cos(theta) * radii.x * 1.04,
      center.y + cosPhi * radii.y * 1.04,
      center.z + sinPhi * Math.sin(theta) * radii.z * 1.04
    );
  }
};

const sampleSegment = (out: number[], a: THREE.Vector3, b: THREE.Vector3, count: number): void => {
  for (let i = 0; i < count; i++) {
    const t = (i + 0.5) / count;
    out.push(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, a.z + (b.z - a.z) * t);
  }
};

/** Low-poly wire-frame lawn reindeer (faces +x) wrapped in mini lights, with antlers. */
const buildDeer = (ctx: BuildContext, anchor: House3dAnchor, id: string): FixtureView => {
  const root = new THREE.Group();
  const pickables: THREE.Object3D[] = [];
  const rand = mulberry32(anchor.id.length * 389 + 11);
  const wireMat = new THREE.MeshStandardMaterial({ color: 0xd8d2c4, emissive: 0x000000, roughness: 0.6, metalness: 0.3, wireframe: true });
  const frameMat = new THREE.MeshStandardMaterial({ color: 0x8c7d68, emissive: 0x000000, roughness: 0.7, metalness: 0.4, flatShading: true });
  const noseMat = new THREE.MeshStandardMaterial({ color: 0x3a1010, emissive: 0x000000, roughness: 0.4 });
  const V = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
  const lights: number[] = [];
  const add = (mesh: THREE.Mesh) => {
    root.add(mesh);
    mark(mesh, id, pickables);
  };

  const ellipsoid = (center: THREE.Vector3, radii: THREE.Vector3, tilt = 0) => {
    const mesh = new THREE.Mesh(new THREE.IcosahedronGeometry(1, 1), wireMat);
    mesh.position.copy(center);
    mesh.scale.copy(radii);
    mesh.rotation.z = tilt;
    add(mesh);
  };

  const bodyCenter = V(0, 1.0, 0);
  const bodyRadii = V(0.55, 0.28, 0.24);
  ellipsoid(bodyCenter, bodyRadii);
  sampleEllipsoid(lights, bodyCenter, bodyRadii, 70, rand);

  for (const [x, z] of [[0.34, 0.11], [0.34, -0.11], [-0.36, 0.11], [-0.36, -0.11]]) {
    const hip = V(x * 0.95, 0.92, z);
    const knee = V(x + (x > 0 ? 0.04 : -0.06), 0.46, z);
    const hoof = V(x, 0.02, z);
    add(cylinderBetween(hip, knee, 0.045, frameMat));
    add(cylinderBetween(knee, hoof, 0.03, frameMat));
    sampleSegment(lights, hip, knee, 5);
    sampleSegment(lights, knee, hoof, 5);
  }

  const neckBase = V(0.42, 1.1, 0);
  const neckTop = V(0.6, 1.55, 0);
  add(cylinderBetween(neckBase, neckTop, 0.1, wireMat, 8));
  sampleSegment(lights, neckBase, neckTop, 10);

  const headCenter = V(0.72, 1.6, 0);
  const headRadii = V(0.19, 0.12, 0.11);
  ellipsoid(headCenter, headRadii, -0.35);
  sampleEllipsoid(lights, headCenter, headRadii, 16, rand);
  add(cylinderBetween(V(0.82, 1.58, 0), V(0.92, 1.52, 0), 0.055, wireMat, 6));
  const nose = new THREE.Mesh(new THREE.SphereGeometry(0.038, 10, 8), noseMat);
  nose.position.set(0.94, 1.515, 0);
  add(nose);
  for (const side of [1, -1]) {
    add(cylinderBetween(V(0.64, 1.68, 0.07 * side), V(0.6, 1.78, 0.14 * side), 0.03, wireMat, 4));
  }

  for (const side of [1, -1]) {
    const base = V(0.67, 1.7, 0.05 * side);
    const fork = V(0.6, 1.92, 0.16 * side);
    const upper = V(0.55, 2.03, 0.22 * side);
    const tip = V(0.48, 2.16, 0.28 * side);
    const tines: Array<[THREE.Vector3, THREE.Vector3]> = [
      [base, fork],
      [fork, upper],
      [upper, tip],
      [fork, V(0.73, 2.07, 0.2 * side)],
      [upper, V(0.63, 2.22, 0.3 * side)],
      [tip, V(0.38, 2.24, 0.3 * side)]
    ];
    for (const [a, b] of tines) {
      add(cylinderBetween(a, b, 0.022, frameMat, 5));
      sampleSegment(lights, a, b, 3);
    }
  }
  add(cylinderBetween(V(-0.54, 1.1, 0), V(-0.66, 1.22, 0), 0.045, wireMat, 5));

  const positions = new Float32Array(lights);
  const phase = new Float32Array(positions.length / 3);
  for (let i = 0; i < phase.length; i++) phase[i] = rand() * Math.PI * 2;
  const mini = makeMiniLightPoints(ctx, positions, 0.12);
  root.add(mini.points);
  const twinkler = createTwinkler(mini.points, mini.colors, mini.count, phase);
  const emitter = createEmitter(ctx, root, new THREE.Vector3(0.15, 1.15, 0.7), {
    spriteScale: 2.2,
    lightMax: 6,
    distance: 7,
    spriteOpacity: 0.3
  });
  let clock = 0;

  return {
    id,
    anchor,
    root,
    pickables,
    lightIds: [],
    setState(state) {
      if (!state || state.level <= 0.001) {
        wireMat.emissive.setRGB(0, 0, 0);
        frameMat.emissive.setRGB(0, 0, 0);
        noseMat.emissive.setRGB(0, 0, 0);
        twinkler.set(null, 0, clock);
        emitter.set(null, 0);
        return;
      }
      const color = rgbToColor(state.color, new THREE.Color());
      wireMat.emissive.copy(color).multiplyScalar(0.55 * state.level);
      frameMat.emissive.copy(color).multiplyScalar(0.2 * state.level);
      noseMat.emissive.setRGB(1, 0.08, 0.05).multiplyScalar(0.4 + state.level);
      twinkler.set(color, state.level, clock);
      emitter.set(color, state.level);
    },
    tick(time) {
      clock = time;
      twinkler.tick(time);
    }
  };
};

/** Three-ball snowman (faces +z / the street) with a top hat, carrot nose, scarf and a light garland. */
const buildSnowman = (ctx: BuildContext, anchor: House3dAnchor, id: string): FixtureView => {
  const root = new THREE.Group();
  const pickables: THREE.Object3D[] = [];
  const rand = mulberry32(anchor.id.length * 211 + 5);
  const snowMat = new THREE.MeshStandardMaterial({ color: 0xeef2fa, emissive: 0x000000, roughness: 0.85 });
  const coalMat = new THREE.MeshStandardMaterial({ color: 0x141414, roughness: 0.6 });
  const carrotMat = new THREE.MeshStandardMaterial({ color: 0xe8741c, emissive: 0x2a1000, roughness: 0.6 });
  const hatMat = new THREE.MeshStandardMaterial({ color: 0x161616, roughness: 0.55 });
  const redMat = new THREE.MeshStandardMaterial({ color: 0xb3202a, emissive: 0x000000, roughness: 0.8 });
  const twigMat = new THREE.MeshStandardMaterial({ color: 0x4a3426, roughness: 1 });
  const add = (mesh: THREE.Mesh, pick = true) => {
    root.add(mesh);
    if (pick) mark(mesh, id, pickables);
    return mesh;
  };

  const balls: Array<[number, number]> = [[0.42, 0.4], [0.31, 1.02], [0.22, 1.5]];
  for (const [radius, y] of balls) {
    const ball = shadow(new THREE.Mesh(new THREE.SphereGeometry(radius, 24, 16), snowMat));
    ball.position.y = y;
    add(ball);
  }

  const dot = new THREE.SphereGeometry(1, 8, 6);
  const coal = (x: number, y: number, z: number, r: number) => {
    const m = add(new THREE.Mesh(dot, coalMat), false);
    m.position.set(x, y, z);
    m.scale.setScalar(r);
  };
  coal(-0.075, 1.57, 0.19, 0.025);
  coal(0.075, 1.57, 0.19, 0.025);
  for (let i = 0; i < 5; i++) {
    const a = -0.5 + i * 0.25;
    coal(Math.sin(a) * 0.1, 1.43 - Math.cos(a) * 0.03, 0.2, 0.014);
  }
  for (const y of [0.9, 1.03, 1.16]) coal(0, y, Math.sqrt(Math.max(0, 0.31 ** 2 - (y - 1.02) ** 2)) + 0.005, 0.03);

  const nose = add(new THREE.Mesh(new THREE.ConeGeometry(0.035, 0.2, 8), carrotMat));
  nose.rotation.x = Math.PI / 2;
  nose.position.set(0, 1.5, 0.3);

  const brim = add(new THREE.Mesh(new THREE.CylinderGeometry(0.26, 0.26, 0.03, 24), hatMat));
  brim.position.y = 1.69;
  const crown = add(new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.17, 0.26, 24), hatMat));
  crown.position.y = 1.83;
  const band = add(new THREE.Mesh(new THREE.CylinderGeometry(0.172, 0.172, 0.06, 24), redMat), false);
  band.position.y = 1.73;

  const scarf = add(new THREE.Mesh(new THREE.TorusGeometry(0.22, 0.05, 8, 24), redMat));
  scarf.rotation.x = Math.PI / 2;
  scarf.position.y = 1.31;
  const tail = add(new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.3, 0.03), redMat), false);
  tail.position.set(0.12, 1.16, 0.24);
  tail.rotation.z = 0.15;

  for (const side of [1, -1]) {
    const shoulder = new THREE.Vector3(0.27 * side, 1.1, 0);
    const hand = new THREE.Vector3(0.68 * side, 1.38, 0.05);
    add(cylinderBetween(shoulder, hand, 0.022, twigMat, 5));
    const at = shoulder.clone().lerp(hand, 0.75);
    add(cylinderBetween(at, at.clone().add(new THREE.Vector3(0.05 * side, 0.14, 0)), 0.014, twigMat, 4), false);
  }

  // A garland of mini lights spiralling down the two lower balls.
  const lights: number[] = [];
  const spiral = (radius: number, y: number, turns: number, count: number) => {
    for (let i = 0; i < count; i++) {
      const t = i / count;
      const cosPhi = 0.75 - t * 1.4;
      const sinPhi = Math.sqrt(Math.max(0, 1 - cosPhi * cosPhi));
      const angle = t * Math.PI * 2 * turns;
      lights.push(Math.cos(angle) * sinPhi * radius * 1.05, y + cosPhi * radius * 1.05, Math.sin(angle) * sinPhi * radius * 1.05);
    }
  };
  spiral(0.42, 0.4, 3, 60);
  spiral(0.31, 1.02, 2.5, 36);
  const positions = new Float32Array(lights);
  const phase = new Float32Array(positions.length / 3);
  for (let i = 0; i < phase.length; i++) phase[i] = rand() * Math.PI * 2;
  const mini = makeMiniLightPoints(ctx, positions, 0.12);
  root.add(mini.points);
  const twinkler = createTwinkler(mini.points, mini.colors, mini.count, phase);
  const emitter = createEmitter(ctx, root, new THREE.Vector3(0, 0.95, 0.75), {
    spriteScale: 2.4,
    lightMax: 7,
    distance: 8,
    spriteOpacity: 0.35
  });
  let clock = 0;

  return {
    id,
    anchor,
    root,
    pickables,
    lightIds: [],
    setState(state) {
      if (!state || state.level <= 0.001) {
        snowMat.emissive.setRGB(0, 0, 0);
        redMat.emissive.setRGB(0, 0, 0);
        twinkler.set(null, 0, clock);
        emitter.set(null, 0);
        return;
      }
      const color = rgbToColor(state.color, new THREE.Color());
      snowMat.emissive.copy(color).multiplyScalar(0.28 * state.level);
      redMat.emissive.setRGB(0.5, 0.04, 0.05).multiplyScalar(state.level);
      twinkler.set(color, state.level, clock);
      emitter.set(color, state.level);
    },
    tick(time) {
      clock = time;
      twinkler.tick(time);
    }
  };
};

const STRIP_THICKNESS = 0.085;
const STRIP_OFF = new THREE.Color(0x1b2030);

const buildStrip = (
  ctx: BuildContext,
  anchor: House3dAnchor,
  id: string,
  points: Vec3[],
  initialSegments: number
): FixtureView => {
  const root = new THREE.Group();
  const pickables: THREE.Object3D[] = [];
  let path: THREE.Vector3[] = [];
  let lengths: number[] = [0];
  let total = 0.001;
  const setPath = (pts: Vec3[]) => {
    path = pts.map(vec);
    lengths = [0];
    for (let i = 1; i < path.length; i++) lengths.push(lengths[i - 1] + path[i].distanceTo(path[i - 1]));
    total = Math.max(0.001, lengths[lengths.length - 1]);
  };
  setPath(points);

  const coreMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
  const haloMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0.2,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    fog: false
  });
  const unitBox = new THREE.BoxGeometry(1, 1, 1);
  const haloBox = new THREE.BoxGeometry(1, 1, 1);

  let segments = 0;
  let core: THREE.InstancedMesh | null = null;
  let halo: THREE.InstancedMesh | null = null;
  let current: RGB[] | null = null;

  const emitterCount = total > 14 ? 3 : total > 9 ? 2 : 1;
  const emitters: Emitter[] = [];
  const emitterPosition = (i: number) => {
    const pos = positionAt(path, lengths, total, (i + 0.5) / emitterCount).pos.clone();
    pos.z += 0.7;
    pos.y -= 0.1;
    return pos;
  };
  for (let i = 0; i < emitterCount; i++) {
    emitters.push(createEmitter(ctx, root, emitterPosition(i), { lightMax: 9, distance: 10, decay: 1.7 }));
  }

  function positionAt(pts: THREE.Vector3[], cum: number[], len: number, fraction: number) {
    const d = clamp01(fraction) * len;
    let i = 1;
    while (i < cum.length - 1 && cum[i] < d) i++;
    const segLen = Math.max(1e-6, cum[i] - cum[i - 1]);
    const t = (d - cum[i - 1]) / segLen;
    const pos = new THREE.Vector3().lerpVectors(pts[i - 1], pts[i], t);
    const dir = new THREE.Vector3().subVectors(pts[i], pts[i - 1]).normalize();
    return { pos, dir };
  }

  const rebuild = (count: number) => {
    for (const mesh of [core, halo]) {
      if (mesh) {
        root.remove(mesh);
        mesh.dispose();
      }
    }
    pickables.length = 0;
    segments = count;
    core = new THREE.InstancedMesh(unitBox, coreMat, count);
    halo = new THREE.InstancedMesh(haloBox, haloMat, count);
    core.frustumCulled = false;
    halo.frustumCulled = false;
    halo.renderOrder = 4;

    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const s = new THREE.Vector3();
    const xAxis = new THREE.Vector3(1, 0, 0);
    const segLength = total / count;
    for (let i = 0; i < count; i++) {
      const { pos, dir } = positionAt(path, lengths, total, (i + 0.5) / count);
      q.setFromUnitVectors(xAxis, dir);
      s.set(Math.max(0.05, segLength * 0.86), STRIP_THICKNESS, STRIP_THICKNESS);
      m.compose(pos, q, s);
      core.setMatrixAt(i, m);
      s.set(segLength * 1.05, STRIP_THICKNESS * 3.4, STRIP_THICKNESS * 3.4);
      m.compose(pos, q, s);
      halo.setMatrixAt(i, m);
      core.setColorAt(i, STRIP_OFF);
      halo.setColorAt(i, tmpColor.setRGB(0, 0, 0));
    }
    core.instanceMatrix.needsUpdate = true;
    halo.instanceMatrix.needsUpdate = true;
    if (core.instanceColor) core.instanceColor.needsUpdate = true;
    if (halo.instanceColor) halo.instanceColor.needsUpdate = true;
    core.computeBoundingSphere();
    halo.computeBoundingSphere();
    root.add(core, halo);
    mark(core, id, pickables);
    mark(halo, id, pickables);
    applyColors();
  };

  const colorAt = (i: number): RGB => {
    if (!current || current.length === 0) return { r: 0, g: 0, b: 0 };
    const src = current[Math.min(current.length - 1, Math.floor((i * current.length) / segments))];
    return src;
  };

  function applyColors() {
    if (!core || !halo) return;
    const c = new THREE.Color();
    const h = new THREE.Color();
    for (let i = 0; i < segments; i++) {
      if (!current) {
        core.setColorAt(i, STRIP_OFF);
        halo.setColorAt(i, h.setRGB(0, 0, 0));
        continue;
      }
      const rgb = colorAt(i);
      rgbToColor(rgb, c);
      const lum = Math.max(rgb.r, rgb.g, rgb.b) / 255;
      // keep dark segments faintly visible so the strip path stays readable
      core.setColorAt(i, lum < 0.04 ? STRIP_OFF : c);
      halo.setColorAt(i, h.copy(c).multiplyScalar(lum));
    }
    if (core.instanceColor) core.instanceColor.needsUpdate = true;
    if (halo.instanceColor) halo.instanceColor.needsUpdate = true;

    emitters.forEach((emitter, index) => {
      if (!current) {
        emitter.set(null, 0);
        return;
      }
      const from = Math.floor((index * segments) / emitters.length);
      const to = Math.max(from + 1, Math.floor(((index + 1) * segments) / emitters.length));
      let r = 0;
      let g = 0;
      let b = 0;
      for (let i = from; i < to; i++) {
        const rgb = colorAt(i);
        r += rgb.r;
        g += rgb.g;
        b += rgb.b;
      }
      const n = to - from;
      const avg = { r: r / n, g: g / n, b: b / n };
      const peak = Math.max(avg.r, avg.g, avg.b);
      if (peak < 6) {
        emitter.set(null, 0);
        return;
      }
      // normalise hue, drive intensity from brightness
      const hue = { r: (avg.r / peak) * 255, g: (avg.g / peak) * 255, b: (avg.b / peak) * 255 };
      emitter.set(rgbToColor(hue, new THREE.Color()), Math.max(0.15, peak / 255));
    });
  }

  rebuild(initialSegments);

  return {
    id,
    anchor,
    root,
    pickables,
    lightIds: [],
    setSegmentCount(count) {
      const next = Math.max(1, Math.round(count));
      if (next !== segments) rebuild(next);
    },
    getPoints() {
      return path.map(p => ({ x: p.x, y: p.y, z: p.z }));
    },
    setPoints(next) {
      if (next.length < 2) return;
      setPath(next);
      emitters.forEach((emitter, i) => {
        const pos = emitterPosition(i);
        emitter.light.position.copy(pos);
        emitter.sprite?.position.copy(pos);
      });
      rebuild(segments);
    },
    setState(state) {
      if (!state || state.level <= 0.001) {
        current = null;
        applyColors();
        return;
      }
      if (state.segmentColors && state.segmentColors.length > 0) {
        current = state.segmentColors;
      } else {
        const k = state.level;
        current = [{ r: state.color.r * k, g: state.color.g * k, b: state.color.b * k }];
      }
      applyColors();
    },
    tick() {}
  };
};

const RESIZABLE_TYPES = new Set<FixtureMeshType>(['bush', 'tree', 'lamp_post', 'deer', 'snowman']);

const buildFixture = (
  type: FixtureMeshType,
  ctx: BuildContext,
  anchor: House3dAnchor,
  id: string,
  stripPoints: Vec3[] | undefined,
  segments: number
): FixtureView => {
  const scaled = (view: FixtureView): FixtureView => {
    view.root.scale.setScalar(anchor.size ?? 1);
    return view;
  };
  switch (type) {
    case 'sconce':
      return buildSconce(ctx, anchor, id);
    case 'lamp_post':
      return scaled(buildLampPost(ctx, anchor, id));
    case 'bush':
      return buildBush(ctx, anchor, id);
    case 'tree':
      return buildTree(ctx, anchor, id);
    case 'window':
      return buildWindow(ctx, anchor, id);
    case 'flood':
      return buildFlood(ctx, anchor, id);
    case 'deer':
      return scaled(buildDeer(ctx, anchor, id));
    case 'snowman':
      return scaled(buildSnowman(ctx, anchor, id));
    case 'strip':
    default:
      return buildStrip(
        ctx,
        anchor,
        id,
        stripPoints ?? anchor.stripPoints ?? buildDefaultStripAround(anchor.position),
        segments
      );
  }
};

// ---------------------------------------------------------------------------
// Procedural house (matches the real front photo, garage on the right)
// ---------------------------------------------------------------------------

const tiledCanvasTexture = (
  width: number,
  height: number,
  repeat: [number, number],
  paint: (g: CanvasRenderingContext2D) => void
): THREE.CanvasTexture => {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const g = canvas.getContext('2d');
  if (g) paint(g);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(repeat[0], repeat[1]);
  return texture;
};

/** Running-bond dark red-brown brick; one tile is 0.4 m wide and four 6.75 cm courses tall. */
const createBrickTexture = (): THREE.CanvasTexture => {
  const rand = mulberry32(31);
  return tiledCanvasTexture(128, 64, [1 / 0.4, 1 / 0.27], g => {
    g.fillStyle = '#5e5650';
    g.fillRect(0, 0, 128, 64);
    for (let row = 0; row < 4; row++) {
      const offset = row % 2 === 0 ? 0 : 32;
      for (let col = -1; col < 3; col++) {
        const k = 0.8 + rand() * 0.35;
        g.fillStyle = `rgb(${Math.round(0x4f * k)},${Math.round(0x2d * k)},${Math.round(0x27 * k)})`;
        g.fillRect(col * 64 + offset + 1.5, row * 16 + 1.5, 61, 13);
      }
    }
  });
};

/** Lap siding: one tile is a 0.2 m course with the overlap shadow along its lower edge. */
const createLapSidingTexture = (): THREE.CanvasTexture =>
  tiledCanvasTexture(16, 32, [1, 1 / 0.2], g => {
    const grad = g.createLinearGradient(0, 0, 0, 32);
    grad.addColorStop(0, '#ffffff');
    grad.addColorStop(0.8, '#ebebeb');
    grad.addColorStop(0.88, '#8c8c8c');
    grad.addColorStop(1, '#c4c4c4');
    g.fillStyle = grad;
    g.fillRect(0, 0, 16, 32);
  });

/** BoxGeometry with UVs in metres, so tiled brick and siding keep one scale on every wall. */
const worldUvBox = (w: number, h: number, d: number): THREE.BoxGeometry => {
  const geometry = new THREE.BoxGeometry(w, h, d);
  const uv = geometry.getAttribute('uv') as THREE.BufferAttribute;
  const faceSizes: Array<[number, number]> = [[d, h], [d, h], [w, d], [w, d], [w, h], [w, h]];
  faceSizes.forEach(([su, sv], face) => {
    for (let v = 0; v < 4; v++) {
      const i = face * 4 + v;
      uv.setXY(i, uv.getX(i) * su, uv.getY(i) * sv);
    }
  });
  uv.needsUpdate = true;
  return geometry;
};

/** Hip roof over [x0,x1]×[z0,z1] (eave outline) with the ridge along x, inset `hipInset` from each end. */
const hipRoofGeometry = (
  x0: number, x1: number, z0: number, z1: number,
  eaveY: number, ridgeY: number, hipInset: number
): THREE.BufferGeometry => {
  const zm = (z0 + z1) / 2;
  const inset = Math.min(hipInset, (x1 - x0) / 2 - 0.01);
  const a = [x0, eaveY, z1];
  const b = [x1, eaveY, z1];
  const c = [x1, eaveY, z0];
  const d = [x0, eaveY, z0];
  const r1 = [x0 + inset, ridgeY, zm];
  const r2 = [x1 - inset, ridgeY, zm];
  const triangles = [
    a, b, r2, a, r2, r1, // front slope
    c, d, r1, c, r1, r2, // back slope
    d, a, r1, // left hip
    b, c, r2, // right hip
    a, d, c, a, c, b // soffit
  ];
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(triangles.flat(), 3));
  geometry.computeVertexNormals();
  return geometry;
};

const buildSplitLevelHouse = (glow: THREE.Texture): THREE.Group => {
  const house = new THREE.Group();
  const rand = mulberry32(42);
  const D = HOUSE_DIMENSIONS;

  const brick = new THREE.MeshStandardMaterial({ color: 0xffffff, map: createBrickTexture(), roughness: 0.95 });
  const siding = new THREE.MeshStandardMaterial({ color: 0xc8c0b0, map: createLapSidingTexture(), roughness: 0.85 });
  const roofMat = new THREE.MeshStandardMaterial({ color: 0x2b2f36, roughness: 0.92 });
  const trim = new THREE.MeshStandardMaterial({ color: 0x24272c, roughness: 0.7 });
  const concrete = new THREE.MeshStandardMaterial({ color: 0x9c998f, roughness: 0.95 });
  const jointMat = new THREE.MeshStandardMaterial({ color: 0x5c5a55, roughness: 1 });
  const asphalt = new THREE.MeshStandardMaterial({ color: 0x1c1f24, roughness: 0.95 });
  const garageDoorMat = new THREE.MeshStandardMaterial({ color: 0x2a2d33, roughness: 0.6, metalness: 0.15 });
  const grooveMat = new THREE.MeshStandardMaterial({ color: 0x16181c, roughness: 0.8 });
  const entryDoorMat = new THREE.MeshStandardMaterial({ color: 0x4a2e1e, roughness: 0.55 });
  const doorPanelMat = new THREE.MeshStandardMaterial({ color: 0x3a2317, roughness: 0.6 });
  const woodMat = new THREE.MeshStandardMaterial({ color: 0x6d5645, roughness: 0.95 });
  const mulchMat = new THREE.MeshStandardMaterial({ color: 0x3a2e26, roughness: 1 });
  const rockMat = new THREE.MeshStandardMaterial({ color: 0x9d978c, roughness: 0.9 });
  const blackMetal = new THREE.MeshStandardMaterial({ color: 0x141619, roughness: 0.45, metalness: 0.35 });
  const dimGlass = new THREE.MeshStandardMaterial({ color: 0x0f1626, emissive: 0x16233f, emissiveIntensity: 0.6, roughness: 0.2 });
  // Room windows are decoration only: they stay dark so nothing looks like a light that is on.
  // Only a "window" fixture mapped to a real Home Assistant light glows.
  const warmGlass = dimGlass;
  const wreathMat = new THREE.MeshStandardMaterial({ color: 0x1f5a2e, roughness: 0.95 });
  const bowMat = new THREE.MeshStandardMaterial({ color: 0xb01c24, roughness: 0.6 });

  const box = (
    w: number, h: number, d: number,
    x: number, y: number, z: number,
    material: THREE.Material,
    cast = true,
    receive = true
  ): THREE.Mesh => {
    const mesh = shadow(new THREE.Mesh(worldUvBox(w, h, d), material), cast, receive);
    mesh.position.set(x, y, z);
    house.add(mesh);
    return mesh;
  };

  /** Triangular-prism gable roof. `axis` is the ridge direction. */
  const gableRoof = (
    axis: 'x' | 'z',
    x0: number, x1: number, z0: number, z1: number,
    eaveY: number, ridgeY: number
  ) => {
    const shape = new THREE.Shape();
    let geometry: THREE.ExtrudeGeometry;
    if (axis === 'x') {
      // profile in (u = -z, v = y), extruded along +x
      const front = -z1;
      const back = -z0;
      const mid = (front + back) / 2;
      shape.moveTo(front, eaveY - 0.14);
      shape.lineTo(back, eaveY - 0.14);
      shape.lineTo(back, eaveY);
      shape.lineTo(mid, ridgeY);
      shape.lineTo(front, eaveY);
      shape.closePath();
      geometry = new THREE.ExtrudeGeometry(shape, { depth: x1 - x0, bevelEnabled: false });
      geometry.rotateY(Math.PI / 2);
      geometry.translate(x0, 0, 0);
    } else {
      const mid = (x0 + x1) / 2;
      shape.moveTo(x0, eaveY - 0.14);
      shape.lineTo(x1, eaveY - 0.14);
      shape.lineTo(x1, eaveY);
      shape.lineTo(mid, ridgeY);
      shape.lineTo(x0, eaveY);
      shape.closePath();
      geometry = new THREE.ExtrudeGeometry(shape, { depth: z1 - z0, bevelEnabled: false });
      geometry.translate(0, 0, z0);
    }
    const mesh = shadow(new THREE.Mesh(geometry, roofMat));
    house.add(mesh);
  };

  /** Dark-trimmed window on a wall plane; `rotY` turns it to face +x (π/2), -x (-π/2) or -z (π). */
  const windowAt = (x: number, y: number, z: number, w: number, h: number, glassMaterial: THREE.Material, rotY = 0) => {
    const group = new THREE.Group();
    group.position.set(x, y, z);
    group.rotation.y = rotY;
    const glass = new THREE.Mesh(new THREE.PlaneGeometry(w, h), glassMaterial);
    glass.position.z = 0.012;
    group.add(glass);
    const t = 0.08;
    for (const [bw, bh, bx, by] of [
      [w + t * 2, t, 0, h / 2 + t / 2],
      [w + t * 2, t, 0, -h / 2 - t / 2],
      [t, h, -w / 2 - t / 2, 0],
      [t, h, w / 2 + t / 2, 0],
      [0.04, h, 0, 0]
    ] as Array<[number, number, number, number]>) {
      const bar = new THREE.Mesh(new THREE.BoxGeometry(bw, bh, 0.06), trim);
      bar.position.set(bx, by, 0.03);
      group.add(bar);
    }
    const sill = new THREE.Mesh(new THREE.BoxGeometry(w + 0.26, 0.05, 0.1), trim);
    sill.position.set(0, -h / 2 - t - 0.02, 0.05);
    group.add(sill);
    house.add(group);
  };

  // ---- Two-story split-level wing (x -8..0) ----
  const wingW = D.wingX1 - D.wingX0;
  const wingCx = (D.wingX0 + D.wingX1) / 2;
  const upperH = D.upperTopY - D.floorY;
  // brick daylight lower level, set back under the cantilever
  box(wingW, D.floorY, D.lowerFront - D.wingBack, wingCx, D.floorY / 2, (D.lowerFront + D.wingBack) / 2, brick);
  // beige lap-siding upper story, cantilevered forward over the brick
  box(wingW, upperH, D.upperFront - D.wingBack, wingCx, D.floorY + upperH / 2, (D.upperFront + D.wingBack) / 2, siding);
  // charcoal soffit under the cantilever, band and frieze boards, corner boards
  box(wingW, 0.04, D.upperFront - D.lowerFront, wingCx, D.floorY - 0.02, (D.upperFront + D.lowerFront) / 2, trim, false, true);
  box(wingW + 0.04, 0.22, 0.04, wingCx, D.floorY + 0.09, D.upperFront + 0.02, trim);
  box(wingW + 0.04, 0.16, 0.04, wingCx, D.upperTopY - 0.08, D.upperFront + 0.02, trim);
  for (const x of [D.wingX0, D.wingX1]) {
    box(0.1, upperH, 0.1, x, D.floorY + upperH / 2, D.upperFront - 0.03, trim);
    box(0.1, upperH, 0.1, x, D.floorY + upperH / 2, D.wingBack + 0.03, trim);
  }
  // front: lower daylight window (the second one is the downstairs_window fixture) and two upper windows
  windowAt(-6.0, 1.05, D.lowerFront, 1.1, 0.95, dimGlass);
  windowAt(-6.0, 3.75, D.upperFront, 1.0, 1.15, dimGlass);
  windowAt(-2.4, 3.75, D.upperFront, 1.0, 1.15, warmGlass);
  // right side wall above the garage roof, facing the driveway
  windowAt(D.wingX1, 4.2, -0.5, 0.7, 0.9, warmGlass, Math.PI / 2);
  windowAt(D.wingX1, 4.2, -1.8, 0.7, 0.9, dimGlass, Math.PI / 2);
  // left side wall
  windowAt(D.wingX0, 3.75, -3.0, 1.0, 1.15, dimGlass, -Math.PI / 2);
  windowAt(D.wingX0, 1.05, -3.0, 1.0, 0.9, dimGlass, -Math.PI / 2);

  // charcoal hip roof with dark fascia
  const ov = D.hipOverhang;
  const hx0 = D.wingX0 - ov;
  const hx1 = D.wingX1 + ov;
  const hz0 = D.wingBack - ov;
  const hz1 = D.upperFront + ov;
  house.add(shadow(new THREE.Mesh(hipRoofGeometry(hx0, hx1, hz0, hz1, D.hipEaveY, D.hipEaveY + 1.75, 2.4), roofMat)));
  box(hx1 - hx0 + 0.05, 0.2, 0.05, (hx0 + hx1) / 2, D.hipEaveY - 0.08, hz1, trim);
  box(hx1 - hx0 + 0.05, 0.2, 0.05, (hx0 + hx1) / 2, D.hipEaveY - 0.08, hz0, trim);
  box(0.05, 0.2, hz1 - hz0, hx0, D.hipEaveY - 0.08, (hz0 + hz1) / 2, trim);
  box(0.05, 0.2, hz1 - hz0, hx1, D.hipEaveY - 0.08, (hz0 + hz1) / 2, trim);

  // ---- Single-story brick garage + entry wing (x 0..9.2) ----
  box(D.garageX1 - D.entryX1, D.garageWallY, D.garageFront - D.garageBack, (D.entryX1 + D.garageX1) / 2, D.garageWallY / 2, (D.garageFront + D.garageBack) / 2, brick);
  // entry block, recessed into the inside corner beside the two-story wing
  box(D.entryX1 - D.wingX1, D.garageWallY, D.entryFront - D.garageBack, (D.wingX1 + D.entryX1) / 2, D.garageWallY / 2, (D.entryFront + D.garageBack) / 2, brick);

  // side-gable roof tied into the two-story wall; its front overhang shelters the entry
  const gx1 = D.garageX1 + 0.45;
  const gz0 = D.garageBack - 0.45;
  const gz1 = D.garageEaveFront;
  const gRidgeY = D.garageWallY + 1.25;
  gableRoof('x', D.wingX1 + 0.02, gx1, gz0, gz1, D.garageWallY, gRidgeY);
  box(gx1 - D.wingX1, 0.2, 0.05, (D.wingX1 + gx1) / 2, D.garageWallY - 0.08, gz1 + 0.02, trim);
  box(gx1 - D.wingX1, 0.2, 0.05, (D.wingX1 + gx1) / 2, D.garageWallY - 0.08, gz0 - 0.02, trim);
  const rakeRun = (gz1 - gz0) / 2;
  const rakeLen = Math.hypot(rakeRun, gRidgeY - D.garageWallY);
  const rakeAngle = Math.atan2(gRidgeY - D.garageWallY, rakeRun);
  for (const [zMid, angle] of [[gz1 - rakeRun / 2, rakeAngle], [gz0 + rakeRun / 2, -rakeAngle]] as Array<[number, number]>) {
    const rake = box(0.06, 0.18, rakeLen, gx1 + 0.03, (D.garageWallY + gRidgeY) / 2 - 0.04, zMid, trim);
    rake.rotation.x = angle;
  }

  // one 16 ft dark charcoal sectional door with horizontal panels
  const doorW = D.garageDoorX1 - D.garageDoorX0;
  const doorCx = (D.garageDoorX0 + D.garageDoorX1) / 2;
  const gf = D.garageFront;
  box(doorW, D.garageDoorH, 0.06, doorCx, D.garageDoorH / 2, gf + 0.01, garageDoorMat);
  for (let i = 1; i < 4; i++) {
    box(doorW - 0.04, 0.025, 0.02, doorCx, (D.garageDoorH / 4) * i, gf + 0.05, grooveMat, false, false);
  }
  box(doorW + 0.2, 0.1, 0.05, doorCx, D.garageDoorH + 0.05, gf + 0.03, trim);
  box(0.1, D.garageDoorH, 0.05, D.garageDoorX0 - 0.05, D.garageDoorH / 2, gf + 0.03, trim);
  box(0.1, D.garageDoorH, 0.05, D.garageDoorX1 + 0.05, D.garageDoorH / 2, gf + 0.03, trim);

  // entry: stoop, dark wood door with raised panels, sidelight, wreath
  const ez = D.entryFront;
  box(D.entryX1 - 0.02, 0.12, gf - ez + 0.5, (D.wingX1 + D.entryX1) / 2, 0.06, (ez + gf + 0.5) / 2, concrete, false, true);
  box(0.92, 2.05, 0.06, 1.0, 0.12 + 1.025, ez + 0.01, entryDoorMat);
  for (const px of [0.79, 1.21]) {
    box(0.3, 0.72, 0.03, px, 1.68, ez + 0.05, doorPanelMat, false, false);
    box(0.3, 0.8, 0.03, px, 0.72, ez + 0.05, doorPanelMat, false, false);
  }
  const sidelight = new THREE.Mesh(new THREE.PlaneGeometry(0.26, 1.9), warmGlass);
  sidelight.position.set(1.65, 1.12, ez + 0.015);
  house.add(sidelight);
  box(0.05, 2.05, 0.05, 1.49, 1.145, ez + 0.03, trim);
  box(0.06, 2.1, 0.05, 0.51, 1.17, ez + 0.03, trim);
  box(0.06, 2.1, 0.05, 1.81, 1.17, ez + 0.03, trim);
  box(1.36, 0.08, 0.05, 1.16, 2.22, ez + 0.03, trim);
  const knob = new THREE.Mesh(new THREE.SphereGeometry(0.035, 8, 8), new THREE.MeshStandardMaterial({ color: 0xd9b25a, metalness: 0.8, roughness: 0.3 }));
  knob.position.set(0.62, 1.1, ez + 0.07);
  house.add(knob);
  const wreath = new THREE.Mesh(new THREE.TorusGeometry(0.2, 0.065, 8, 20), wreathMat);
  wreath.position.set(1.0, 1.78, ez + 0.09);
  house.add(wreath);
  const bow = new THREE.Mesh(new THREE.SphereGeometry(0.06, 8, 8), bowMat);
  bow.position.set(1.0, 1.57, ez + 0.13);
  house.add(bow);

  // ---- Rear: slider and windows; the covered patio sits behind the garage ----
  windowAt(-4.0, 1.05, D.wingBack, 1.8, 1.95, warmGlass, Math.PI);
  windowAt(-6.0, 3.75, D.wingBack, 1.0, 1.15, dimGlass, Math.PI);
  windowAt(-2.0, 3.75, D.wingBack, 1.0, 1.15, warmGlass, Math.PI);
  windowAt(5.8, 1.5, D.garageBack, 0.9, 0.8, dimGlass, Math.PI);
  const patioCx = 4.6;
  box(7.7, 0.1, 3.9, patioCx, 0.05, D.garageBack - 1.95, concrete, false, true);
  // Shed roof tied in just under the garage's rear gutter (strip at y 2.52) and sloping away from it,
  // so the rear eave strip stays visible above the cover.
  const patioRoof = box(7.7, 0.12, 4.0, patioCx, 2.22, D.garageBack - 0.45 - 2.0, roofMat);
  patioRoof.rotation.x = -0.092; // garage end ≈ y 2.40, far end ≈ y 2.04
  for (const x of [patioCx - 3.6, patioCx, patioCx + 3.6]) {
    const post = shadow(new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.07, 2.0, 8), trim));
    post.position.set(x, 1.0, D.garageBack - 4.3);
    house.add(post);
  }

  // ---- Site ----
  // rock-edged bed in front of the two-story wing, running to the entry
  const bedZ1 = 2.0;
  box(wingW + 0.1, 0.04, bedZ1 - D.lowerFront, wingCx + 0.05, 0.02, (D.lowerFront + bedZ1) / 2, mulchMat, false, true);
  const edgeRocks = 46;
  const looseRocks = 34;
  const rocks = shadow(new THREE.InstancedMesh(new THREE.DodecahedronGeometry(1, 0), rockMat, edgeRocks + looseRocks));
  const rockMatrix = new THREE.Matrix4();
  const rockQuat = new THREE.Quaternion();
  const rockEuler = new THREE.Euler();
  const rockPos = new THREE.Vector3();
  const rockScale = new THREE.Vector3();
  for (let i = 0; i < edgeRocks + looseRocks; i++) {
    const edge = i < edgeRocks;
    const size = edge ? 0.09 + rand() * 0.05 : 0.05 + rand() * 0.05;
    if (edge) rockPos.set(D.wingX0 + (i + 0.5) * ((wingW + 0.1) / edgeRocks), size * 0.5, bedZ1 + (rand() - 0.5) * 0.05);
    else rockPos.set(D.wingX0 + 0.2 + rand() * (wingW - 0.3), size * 0.4, D.lowerFront + 0.3 + rand() * (bedZ1 - D.lowerFront - 0.45));
    rockQuat.setFromEuler(rockEuler.set(rand() * 3, rand() * 3, rand() * 3));
    rockScale.set(size, size * 0.7, size);
    rocks.setMatrixAt(i, rockMatrix.compose(rockPos, rockQuat, rockScale));
  }
  rocks.instanceMatrix.needsUpdate = true;
  rocks.computeBoundingSphere();
  house.add(rocks);

  // wide double concrete driveway with a centre joint and transverse saw cuts
  const drX0 = 2.4;
  const drX1 = 9.9;
  const drZ0 = D.garageFront;
  const curbZ = 12.6;
  const drCx = (drX0 + drX1) / 2;
  box(drX1 - drX0, 0.06, curbZ - drZ0, drCx, 0.03, (drZ0 + curbZ) / 2, concrete, false, true);
  box(0.04, 0.064, curbZ - drZ0, drCx, 0.032, (drZ0 + curbZ) / 2, jointMat, false, false);
  for (let z = drZ0 + 3.1; z < curbZ - 0.5; z += 3.1) {
    box(drX1 - drX0, 0.064, 0.04, drCx, 0.032, z, jointMat, false, false);
  }
  // walk from the entry stoop to the driveway
  box(drX0 - 0.1, 0.06, 1.3, (drX0 + 0.1) / 2, 0.03, 0.25, concrete, false, true);

  // sidewalk parallel to the street, curb (cut down at the apron) and street
  const walkZ = 10.0;
  box(80, 0.07, 1.2, 0, 0.035, walkZ, concrete, false, true);
  for (let x = -30; x <= 30; x += 1.5) box(0.03, 0.072, 1.2, x, 0.036, walkZ, jointMat, false, false);
  box(42.1, 0.15, 0.3, -18.95, 0.075, curbZ + 0.15, concrete, false, true);
  box(29.8, 0.15, 0.3, 25.1, 0.075, curbZ + 0.15, concrete, false, true);
  box(80, 0.04, 14, 0, 0.02, curbZ + 7.3, asphalt, false, true);
  const stripeMat = new THREE.MeshStandardMaterial({ color: 0xc9a63c, roughness: 0.8 });
  for (let i = -6; i <= 6; i++) box(1.6, 0.045, 0.14, i * 5, 0.045, curbZ + 7.3, stripeMat, false, true);

  // black mailbox on a post by the curb, left of the apron, with a tiny pinwheel at its base
  const mailX = 1.6;
  const mailZ = 12.2;
  box(0.09, 1.05, 0.09, mailX, 0.525, mailZ, blackMetal);
  box(0.24, 0.2, 0.5, mailX, 1.15, mailZ, blackMetal);
  const mailTop = shadow(new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.12, 0.5, 14, 1, false, Math.PI / 2, Math.PI), blackMetal));
  mailTop.rotation.x = Math.PI / 2;
  mailTop.position.set(mailX, 1.25, mailZ);
  house.add(mailTop);
  const pinwheel = new THREE.Group();
  pinwheel.position.set(mailX + 0.2, 0, mailZ + 0.12);
  const stick = new THREE.Mesh(new THREE.CylinderGeometry(0.008, 0.008, 0.32, 5), new THREE.MeshStandardMaterial({ color: 0x3f8a3a, roughness: 0.7 }));
  stick.position.y = 0.16;
  pinwheel.add(stick);
  const bladeGeo = new THREE.PlaneGeometry(0.09, 0.045);
  bladeGeo.translate(0.045, 0, 0);
  [0xd8312b, 0xf2c230, 0x2f7fd8, 0x3fae4a].forEach((color, i) => {
    const blade = new THREE.Mesh(bladeGeo, new THREE.MeshStandardMaterial({ color, roughness: 0.6, side: THREE.DoubleSide }));
    blade.position.set(0, 0.33, 0.012);
    blade.rotation.z = (i * Math.PI) / 2 + 0.3;
    pinwheel.add(blade);
  });
  house.add(pinwheel);

  // street lamp (static glow)
  const lampPole = shadow(new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.1, 6.5, 8), new THREE.MeshStandardMaterial({ color: 0x2b2f38, roughness: 0.7 })));
  lampPole.position.set(-16, 3.25, 11.6);
  house.add(lampPole);
  const lampGlow = new THREE.Sprite(new THREE.SpriteMaterial({
    map: glow, color: 0xffc47a, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, fog: false, opacity: 0.8
  }));
  lampGlow.scale.setScalar(5);
  lampGlow.position.set(-16, 6.5, 12.1);
  house.add(lampGlow);

  // back fence
  box(32, 0.12, 0.06, 1, 1.4, -22, woodMat);
  box(32, 0.12, 0.06, 1, 0.8, -22, woodMat);
  for (let i = 0; i <= 16; i++) box(0.1, 1.7, 0.1, -15 + i * 2, 0.85, -22, woodMat);

  // static backyard evergreens
  const bgCanopy = new THREE.MeshStandardMaterial({ color: 0x17402a, roughness: 0.95 });
  const bgSpots: Array<[number, number, number]> = [
    [-12, -15, 6.2], [6, -16, 7], [-17, -3, 6], [17, -10, 5.4], [-4, -17, 5], [14, -16, 4.6], [-19, -12, 5.6]
  ];
  for (const [x, z, h] of bgSpots) {
    const r = h * 0.28;
    const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.15, 0.2, h * 0.2, 6), woodMat);
    trunk.position.set(x, h * 0.1, z);
    house.add(trunk);
    for (let i = 0; i < 3; i++) {
      const cone = shadow(new THREE.Mesh(new THREE.ConeGeometry(r * (1 - i * 0.3), h * 0.45, 8), bgCanopy));
      cone.position.set(x, h * 0.28 + i * h * 0.22 + h * 0.22, z);
      house.add(cone);
    }
  }

  return house;
};

/**
 * Midwestern single-story ranch: long facade, attached 2-car garage, low roof —
 * the common Christmas-lights suburban silhouette.
 */
const buildMidwestRanchHouse = (glow: THREE.Texture): THREE.Group => {
  const house = new THREE.Group();
  const brick = new THREE.MeshStandardMaterial({ color: 0xb0a090, roughness: 0.93 });
  const siding = new THREE.MeshStandardMaterial({ color: 0xe4e0d6, roughness: 0.88 });
  const roofMat = new THREE.MeshStandardMaterial({ color: 0x3a4048, roughness: 0.92 });
  const trim = new THREE.MeshStandardMaterial({ color: 0x2a2d32, roughness: 0.7 });
  const concrete = new THREE.MeshStandardMaterial({ color: 0x9c998f, roughness: 0.95 });
  const garageDoorMat = new THREE.MeshStandardMaterial({
    color: 0x2a2d33,
    roughness: 0.6,
    metalness: 0.15,
  });
  const dimGlass = new THREE.MeshStandardMaterial({
    color: 0x0f1626,
    emissive: 0x16233f,
    emissiveIntensity: 0.55,
    roughness: 0.2,
  });

  const box = (
    w: number,
    h: number,
    d: number,
    x: number,
    y: number,
    z: number,
    material: THREE.Material,
    cast = true,
    receive = true
  ): THREE.Mesh => {
    const mesh = shadow(new THREE.Mesh(worldUvBox(w, h, d), material), cast, receive);
    mesh.position.set(x, y, z);
    house.add(mesh);
    return mesh;
  };

  // Long living wing (left/center) + 2-car garage (right), one story
  box(14, 2.75, 9, -2.5, 1.375, -2.8, siding);
  box(8, 2.75, 8, 8.5, 1.375, -2.4, brick);
  // Continuous low gable roofs
  box(15.4, 0.2, 10.2, -2.5, 2.9, -2.8, roofMat);
  box(9, 0.2, 9.2, 8.5, 2.9, -2.4, roofMat);
  // Front porch / entry
  box(3.2, 0.12, 1.6, -1.5, 0.06, 2.2, concrete, false, true);
  box(1.05, 2.15, 0.08, -1.5, 1.15, 1.75, trim);
  box(0.18, 2.2, 0.18, -2.9, 1.1, 2.0, trim);
  box(0.18, 2.2, 0.18, -0.1, 1.1, 2.0, trim);
  box(3.4, 0.14, 0.2, -1.5, 2.25, 2.0, trim);
  // Picture + bedroom windows across the long face
  for (const x of [-8.2, -5.6, -3.0, 0.2, 2.4]) {
    box(1.15, 1.05, 0.05, x, 1.55, 1.72, dimGlass, false, false);
  }
  // Twin garage doors
  box(3.1, 2.15, 0.06, 6.6, 1.1, 1.65, garageDoorMat);
  box(3.1, 2.15, 0.06, 10.2, 1.1, 1.65, garageDoorMat);
  box(7.2, 0.12, 0.08, 8.4, 2.25, 1.68, trim);
  // Wide driveway
  box(8.5, 0.06, 13, 8.5, 0.03, 7.5, concrete, false, true);
  box(44, 0.05, 1.0, 0, 0.025, 13, concrete, false, true);
  box(44, 0.04, 10, 0, 0.02, 19, new THREE.MeshStandardMaterial({ color: 0x1c1f24, roughness: 0.95 }), false, true);

  const lampGlow = new THREE.Sprite(
    new THREE.SpriteMaterial({
      map: glow,
      color: 0xffc47a,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false,
      opacity: 0.75,
    })
  );
  lampGlow.scale.setScalar(4.2);
  lampGlow.position.set(-14, 5.2, 11);
  house.add(lampGlow);

  return house;
};

/** Simplified single-story ranch with an attached 1-car garage (thin v1 pack profile). */
const buildRanchHouse = (glow: THREE.Texture): THREE.Group => {
  const house = new THREE.Group();
  const brick = new THREE.MeshStandardMaterial({ color: 0xb8a090, roughness: 0.92 });
  const siding = new THREE.MeshStandardMaterial({ color: 0xd4cfc4, roughness: 0.88 });
  const roofMat = new THREE.MeshStandardMaterial({ color: 0x3a3f48, roughness: 0.92 });
  const trim = new THREE.MeshStandardMaterial({ color: 0x24272c, roughness: 0.7 });
  const concrete = new THREE.MeshStandardMaterial({ color: 0x9c998f, roughness: 0.95 });
  const garageDoorMat = new THREE.MeshStandardMaterial({ color: 0x2a2d33, roughness: 0.6, metalness: 0.15 });
  const dimGlass = new THREE.MeshStandardMaterial({
    color: 0x0f1626,
    emissive: 0x16233f,
    emissiveIntensity: 0.6,
    roughness: 0.2,
  });

  const box = (
    w: number,
    h: number,
    d: number,
    x: number,
    y: number,
    z: number,
    material: THREE.Material,
    cast = true,
    receive = true
  ): THREE.Mesh => {
    const mesh = shadow(new THREE.Mesh(worldUvBox(w, h, d), material), cast, receive);
    mesh.position.set(x, y, z);
    house.add(mesh);
    return mesh;
  };

  // Living wing (left) + garage (right), single story
  box(10, 2.7, 8, -3, 1.35, -2.5, siding);
  box(5.5, 2.7, 7, 5.5, 1.35, -2.2, brick);
  // Low gable roofs
  box(11.2, 0.18, 9.2, -3, 2.85, -2.5, roofMat);
  box(6.2, 0.18, 8.2, 5.5, 2.85, -2.2, roofMat);
  // Entry
  box(1.0, 2.1, 0.08, -0.5, 1.15, 1.55, trim);
  box(1.4, 0.12, 1.2, -0.5, 0.06, 2.0, concrete, false, true);
  // Windows
  for (const x of [-6.5, -4.2, -1.8]) {
    box(1.1, 1.0, 0.05, x, 1.5, 1.52, dimGlass, false, false);
  }
  // Garage door
  box(3.2, 2.15, 0.06, 5.5, 1.1, 1.35, garageDoorMat);
  box(3.5, 0.12, 0.08, 5.5, 2.25, 1.38, trim);
  // Driveway strip
  box(4.2, 0.06, 12, 5.5, 0.03, 7, concrete, false, true);
  // Sidewalk / street cue
  box(40, 0.05, 1.0, 0, 0.025, 12, concrete, false, true);
  box(40, 0.04, 10, 0, 0.02, 18, new THREE.MeshStandardMaterial({ color: 0x1c1f24, roughness: 0.95 }), false, true);

  const lampGlow = new THREE.Sprite(
    new THREE.SpriteMaterial({
      map: glow,
      color: 0xffc47a,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false,
      opacity: 0.75,
    })
  );
  lampGlow.scale.setScalar(4);
  lampGlow.position.set(-12, 5.5, 10);
  house.add(lampGlow);

  return house;
};

/** Simplified two-story rectangular house without a split-level cantilever (thin v1 pack profile). */
const buildTwoStoryBoxHouse = (glow: THREE.Texture): THREE.Group => {
  const house = new THREE.Group();
  const brick = new THREE.MeshStandardMaterial({ color: 0xa89888, roughness: 0.94 });
  const siding = new THREE.MeshStandardMaterial({ color: 0xcfc8ba, roughness: 0.86 });
  const roofMat = new THREE.MeshStandardMaterial({ color: 0x2b2f36, roughness: 0.92 });
  const trim = new THREE.MeshStandardMaterial({ color: 0x24272c, roughness: 0.7 });
  const concrete = new THREE.MeshStandardMaterial({ color: 0x9c998f, roughness: 0.95 });
  const garageDoorMat = new THREE.MeshStandardMaterial({ color: 0x2a2d33, roughness: 0.6, metalness: 0.15 });
  const dimGlass = new THREE.MeshStandardMaterial({
    color: 0x0f1626,
    emissive: 0x16233f,
    emissiveIntensity: 0.55,
    roughness: 0.2,
  });

  const box = (
    w: number,
    h: number,
    d: number,
    x: number,
    y: number,
    z: number,
    material: THREE.Material,
    cast = true,
    receive = true
  ): THREE.Mesh => {
    const mesh = shadow(new THREE.Mesh(worldUvBox(w, h, d), material), cast, receive);
    mesh.position.set(x, y, z);
    house.add(mesh);
    return mesh;
  };

  // Two-story main box
  box(9, 2.6, 8, -1.5, 1.3, -2.5, brick);
  box(9, 2.5, 8, -1.5, 3.85, -2.5, siding);
  // Hip-ish roof slab
  box(10.2, 0.2, 9.2, -1.5, 5.2, -2.5, roofMat);
  // Attached 2-car garage wing
  box(7, 2.8, 7, 6.5, 1.4, -2.0, brick);
  box(7.8, 0.18, 8, 6.5, 2.95, -2.0, roofMat);
  box(5.5, 2.15, 0.06, 6.5, 1.1, 1.55, garageDoorMat);
  // Entry + windows
  box(1.0, 2.15, 0.08, -3.5, 1.15, 1.55, trim);
  box(1.5, 0.12, 1.4, -3.5, 0.06, 2.1, concrete, false, true);
  for (const [x, y] of [
    [-5, 1.5],
    [-2, 1.5],
    [0.5, 1.5],
    [-5, 3.9],
    [-2, 3.9],
    [0.5, 3.9],
  ] as Array<[number, number]>) {
    box(1.0, 1.05, 0.05, x, y, 1.52, dimGlass, false, false);
  }
  box(5, 0.06, 12, 6.5, 0.03, 7.5, concrete, false, true);
  box(36, 0.05, 1.0, 0, 0.025, 12.5, concrete, false, true);
  box(36, 0.04, 10, 0, 0.02, 18.5, new THREE.MeshStandardMaterial({ color: 0x1c1f24, roughness: 0.95 }), false, true);

  const lampGlow = new THREE.Sprite(
    new THREE.SpriteMaterial({
      map: glow,
      color: 0xffc47a,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false,
      opacity: 0.75,
    })
  );
  lampGlow.scale.setScalar(4.5);
  lampGlow.position.set(-14, 6, 11);
  house.add(lampGlow);

  return house;
};

/** Cape Cod: steep 1.5-story gable, dormers, attached 1-car garage (thin v1 pack profile). */
const buildCapeCodHouse = (glow: THREE.Texture): THREE.Group => {
  const house = new THREE.Group();
  const clapboard = new THREE.MeshStandardMaterial({ color: 0xd8d2c6, roughness: 0.88 });
  const brick = new THREE.MeshStandardMaterial({ color: 0xb0a090, roughness: 0.94 });
  const roofMat = new THREE.MeshStandardMaterial({ color: 0x343940, roughness: 0.92 });
  const trim = new THREE.MeshStandardMaterial({ color: 0x24272c, roughness: 0.7 });
  const concrete = new THREE.MeshStandardMaterial({ color: 0x9c998f, roughness: 0.95 });
  const garageDoorMat = new THREE.MeshStandardMaterial({ color: 0x2a2d33, roughness: 0.6, metalness: 0.15 });
  const dimGlass = new THREE.MeshStandardMaterial({
    color: 0x0f1626,
    emissive: 0x16233f,
    emissiveIntensity: 0.55,
    roughness: 0.2,
  });
  const asphalt = new THREE.MeshStandardMaterial({ color: 0x1c1f24, roughness: 0.95 });

  const box = (
    w: number,
    h: number,
    d: number,
    x: number,
    y: number,
    z: number,
    material: THREE.Material,
    cast = true,
    receive = true
  ): THREE.Mesh => {
    const mesh = shadow(new THREE.Mesh(worldUvBox(w, h, d), material), cast, receive);
    mesh.position.set(x, y, z);
    house.add(mesh);
    return mesh;
  };

  // Main 1.5-story mass (steep gable silhouette via stacked peak boxes)
  box(9.5, 2.6, 7.5, -2.5, 1.3, -2.2, clapboard);
  box(9.5, 1.4, 7.5, -2.5, 3.3, -2.2, clapboard);
  // Steep gable ridge + roof planes
  box(10.4, 0.16, 8.4, -2.5, 4.15, -2.2, roofMat);
  box(7.5, 0.14, 8.4, -2.5, 4.85, -2.2, roofMat);
  box(4.2, 0.12, 8.4, -2.5, 5.45, -2.2, roofMat);
  box(1.6, 0.1, 8.4, -2.5, 5.9, -2.2, roofMat);
  // Front dormers
  for (const x of [-5.2, -2.5, 0.2]) {
    box(1.6, 1.1, 1.4, x, 4.35, 0.9, clapboard);
    box(1.9, 0.1, 1.7, x, 4.95, 0.9, roofMat);
    box(0.85, 0.7, 0.05, x, 4.35, 1.62, dimGlass, false, false);
  }
  // Chimney
  box(0.7, 2.4, 0.7, 0.8, 5.2, -4.5, brick);
  // Entry + windows
  box(1.0, 2.1, 0.08, -3.2, 1.15, 1.6, trim);
  box(1.5, 0.1, 1.3, -3.2, 0.05, 2.1, concrete, false, true);
  for (const x of [-6.2, -0.5, 1.2]) {
    box(1.05, 1.05, 0.05, x, 1.55, 1.58, dimGlass, false, false);
  }
  // Attached 1-car garage (lower wing)
  box(5.2, 2.5, 6.5, 5.8, 1.25, -1.8, clapboard);
  box(5.8, 0.14, 7.2, 5.8, 2.65, -1.8, roofMat);
  box(3.1, 2.05, 0.06, 5.8, 1.05, 1.5, garageDoorMat);
  box(3.4, 0.1, 0.08, 5.8, 2.15, 1.53, trim);
  box(4.0, 0.06, 11, 5.8, 0.03, 6.5, concrete, false, true);
  box(36, 0.05, 1.0, 0, 0.025, 12, concrete, false, true);
  box(36, 0.04, 10, 0, 0.02, 18, asphalt, false, true);

  const lampGlow = new THREE.Sprite(
    new THREE.SpriteMaterial({
      map: glow,
      color: 0xffc47a,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false,
      opacity: 0.75,
    })
  );
  lampGlow.scale.setScalar(4.2);
  lampGlow.position.set(-12, 5.8, 10);
  house.add(lampGlow);

  return house;
};

/** Craftsman bungalow: low pitch, deep porch with columns, thick eaves (thin v1 pack profile). */
const buildCraftsmanHouse = (glow: THREE.Texture): THREE.Group => {
  const house = new THREE.Group();
  const siding = new THREE.MeshStandardMaterial({ color: 0xc4b8a4, roughness: 0.88 });
  const brick = new THREE.MeshStandardMaterial({ color: 0x8f7a68, roughness: 0.94 });
  const roofMat = new THREE.MeshStandardMaterial({ color: 0x2e333a, roughness: 0.92 });
  const trim = new THREE.MeshStandardMaterial({ color: 0x3a342c, roughness: 0.75 });
  const wood = new THREE.MeshStandardMaterial({ color: 0x6a5644, roughness: 0.9 });
  const concrete = new THREE.MeshStandardMaterial({ color: 0x9c998f, roughness: 0.95 });
  const garageDoorMat = new THREE.MeshStandardMaterial({ color: 0x2a2d33, roughness: 0.6, metalness: 0.15 });
  const dimGlass = new THREE.MeshStandardMaterial({
    color: 0x0f1626,
    emissive: 0x16233f,
    emissiveIntensity: 0.5,
    roughness: 0.2,
  });
  const asphalt = new THREE.MeshStandardMaterial({ color: 0x1c1f24, roughness: 0.95 });

  const box = (
    w: number,
    h: number,
    d: number,
    x: number,
    y: number,
    z: number,
    material: THREE.Material,
    cast = true,
    receive = true
  ): THREE.Mesh => {
    const mesh = shadow(new THREE.Mesh(worldUvBox(w, h, d), material), cast, receive);
    mesh.position.set(x, y, z);
    house.add(mesh);
    return mesh;
  };

  // Low main bungalow mass
  box(10, 2.7, 8, -2.2, 1.35, -2.5, siding);
  // Thick eaves / low-pitch roof slabs (wide overhang)
  box(12.2, 0.22, 10.4, -2.2, 2.95, -2.3, roofMat);
  box(8.5, 0.16, 8.2, -2.2, 3.35, -2.5, roofMat);
  // Deep front porch deck + roof
  box(8.5, 0.18, 3.2, -2.5, 0.2, 2.4, wood);
  box(9.2, 0.14, 3.6, -2.5, 2.85, 2.5, roofMat);
  // Porch columns (tapered look: brick pier + wood post)
  for (const x of [-6.0, -3.5, -1.0, 1.5]) {
    box(0.55, 0.55, 0.55, x, 0.45, 3.5, brick);
    box(0.28, 2.1, 0.28, x, 1.55, 3.5, wood);
  }
  // Porch beam / thick eave fascia
  box(8.8, 0.28, 0.35, -2.5, 2.65, 3.7, trim);
  // Entry + windows
  box(1.05, 2.15, 0.08, -2.5, 1.25, 1.55, trim);
  for (const x of [-5.8, -4.0, -0.5, 1.3]) {
    box(1.15, 1.15, 0.05, x, 1.55, 1.52, dimGlass, false, false);
  }
  // Side bay hint
  box(1.8, 2.2, 1.2, -7.0, 1.2, -1.5, siding);
  box(2.2, 0.12, 1.6, -7.0, 2.4, -1.5, roofMat);
  // Attached garage wing
  box(5.5, 2.6, 7, 6.0, 1.3, -2.0, brick);
  box(6.4, 0.16, 8.0, 6.0, 2.75, -2.0, roofMat);
  box(3.2, 2.1, 0.06, 6.0, 1.1, 1.55, garageDoorMat);
  box(3.5, 0.12, 0.08, 6.0, 2.2, 1.58, trim);
  box(4.2, 0.06, 11.5, 6.0, 0.03, 7, concrete, false, true);
  box(38, 0.05, 1.0, 0, 0.025, 12.2, concrete, false, true);
  box(38, 0.04, 10, 0, 0.02, 18.2, asphalt, false, true);

  const lampGlow = new THREE.Sprite(
    new THREE.SpriteMaterial({
      map: glow,
      color: 0xffc47a,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false,
      opacity: 0.75,
    })
  );
  lampGlow.scale.setScalar(4.0);
  lampGlow.position.set(-13, 5.2, 10.5);
  house.add(lampGlow);

  return house;
};

const buildHouse = (glow: THREE.Texture, profile: MeshProfileId = 'split_level'): THREE.Group => {
  if (profile === 'ranch_2car') return buildMidwestRanchHouse(glow);
  if (profile === 'ranch') return buildRanchHouse(glow);
  if (profile === 'two_story_box') return buildTwoStoryBoxHouse(glow);
  if (profile === 'cape_cod') return buildCapeCodHouse(glow);
  if (profile === 'craftsman') return buildCraftsmanHouse(glow);
  return buildSplitLevelHouse(glow);
};

// ---------------------------------------------------------------------------
// Scene controller
// ---------------------------------------------------------------------------

interface CameraAnimation {
  fromPos: THREE.Vector3;
  toPos: THREE.Vector3;
  fromTarget: THREE.Vector3;
  toTarget: THREE.Vector3;
  start: number;
  duration: number;
}

const MODEL_FOOTPRINT_METRES = 16;

export class HouseScene3D {
  readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera: THREE.PerspectiveCamera;
  private readonly controls: OrbitControls;
  private readonly layout = new THREE.Group();
  private readonly fixtureGroup = new THREE.Group();
  private readonly container: HTMLElement;
  private readonly options: HouseScene3DOptions;
  private readonly glow: THREE.Texture;
  private readonly noise: THREE.Texture;
  private readonly buildCtx: BuildContext;
  private readonly fixtures = new Map<string, FixtureView>();
  private readonly lightFixture = new Map<string, string>();
  /** fixture id -> lights that also drive it (see Light.alsoAnchorIds). */
  private readonly alsoLights = new Map<string, string[]>();
  private readonly customSignature = new Map<string, string>();
  private readonly raycaster = new THREE.Raycaster();
  private readonly pointer = new THREE.Vector2();
  private readonly selectionHelper: THREE.Box3Helper;
  private houseGroup: THREE.Group;
  private customRoot: THREE.Group | null = null;
  private flakes: THREE.Points | null = null;
  private flakeSpeeds = new Float32Array(0);
  private garageSide: GarageSide;
  private meshProfile: MeshProfileId;
  private states: Light3dStates = {};
  private selectedLightId: string | null = null;
  private cameraAnimation: CameraAnimation | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private raf = 0;
  private active = true;
  private disposed = false;
  private lastFrame = 0;
  private downAt: { x: number; y: number; time: number } | null = null;
  private hoverRaf = 0;
  private pendingHover: PointerEvent | null = null;
  private pickEnabled: boolean;
  private lastHoverId: string | null = null;
  private readonly sharedResources: ReadonlySet<THREE.Material | THREE.Texture>;
  private currentLights: Light[] = [];

  // ✋ Move / Adjust mode
  private moveMode = false;
  private transform: TransformControls | null = null;
  private transformHelper: THREE.Object3D | null = null;
  /** World-space handle the gizmo drags; converted into the (possibly mirrored) layout space. */
  private readonly editProxy = new THREE.Object3D();
  private readonly waypointGroup = new THREE.Group();
  private readonly waypointGeometry = new THREE.SphereGeometry(0.14, 16, 12);
  private readonly waypointMaterial = new THREE.MeshBasicMaterial({ color: 0x7ad7ff, depthTest: false, transparent: true, opacity: 0.9 });
  private readonly waypointActiveMaterial = new THREE.MeshBasicMaterial({ color: 0xffd34d, depthTest: false, transparent: true, opacity: 0.95 });
  private editFixtureId: string | null = null;
  private editPointIndex: number | null = null;
  private dragStart = '';

  constructor(container: HTMLElement, options: HouseScene3DOptions) {
    this.container = container;
    this.options = options;
    this.garageSide = options.garageSide;
    this.meshProfile = options.meshProfile ?? 'split_level';
    this.pickEnabled = options.pickEnabled ?? false;

    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.15;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.domElement.className = 'house-3d-canvas';
    this.renderer.domElement.style.display = 'block';
    this.renderer.domElement.style.width = '100%';
    this.renderer.domElement.style.height = '100%';
    this.renderer.domElement.style.touchAction = 'none';
    container.appendChild(this.renderer.domElement);

    this.glow = createGlowTexture();
    this.noise = createNoiseTexture();
    this.buildCtx = {
      glow: this.glow,
      iron: new THREE.MeshStandardMaterial({ color: 0x23262d, roughness: 0.5, metalness: 0.5 }),
      rand: mulberry32(99)
    };
    this.sharedResources = new Set<THREE.Material | THREE.Texture>([this.buildCtx.iron, this.glow]);

    this.scene.background = new THREE.Color(0x070b18);
    this.scene.fog = new THREE.FogExp2(0x0a1022, 0.0105);

    this.camera = new THREE.PerspectiveCamera(45, 1, 0.1, 400);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.minDistance = 3;
    this.controls.maxDistance = 90;
    this.controls.maxPolarAngle = Math.PI / 2 - 0.02;

    this.buildEnvironment();
    this.houseGroup = buildHouse(this.glow, this.meshProfile);
    this.layout.add(this.houseGroup, this.fixtureGroup, this.waypointGroup);
    this.scene.add(this.layout, this.editProxy);
    this.buildAnchorFixtures();

    this.selectionHelper = new THREE.Box3Helper(new THREE.Box3(), new THREE.Color(0xffe27a));
    this.selectionHelper.visible = false;
    this.scene.add(this.selectionHelper);

    this.applyGarageSide();
    this.setCameraPreset('street', false);

    const canvas = this.renderer.domElement;
    canvas.addEventListener('pointerdown', this.onPointerDown);
    canvas.addEventListener('pointerup', this.onPointerUp);
    canvas.addEventListener('pointermove', this.onPointerMove);
    canvas.addEventListener('pointerleave', this.onPointerLeave);

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);
    this.resize();
    this.start();
  }

  // -- environment ---------------------------------------------------------

  private buildEnvironment(): void {
    // sky dome with vertical gradient
    const skyGeo = new THREE.SphereGeometry(180, 32, 16);
    const skyColors: number[] = [];
    const pos = skyGeo.getAttribute('position');
    const horizon = new THREE.Color(0x15224a);
    const zenith = new THREE.Color(0x02040d);
    const c = new THREE.Color();
    for (let i = 0; i < pos.count; i++) {
      const h = clamp01(pos.getY(i) / 180);
      c.copy(horizon).lerp(zenith, Math.pow(h, 0.55));
      skyColors.push(c.r, c.g, c.b);
    }
    skyGeo.setAttribute('color', new THREE.Float32BufferAttribute(skyColors, 3));
    const sky = new THREE.Mesh(skyGeo, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide, fog: false, depthWrite: false }));
    sky.renderOrder = -10;
    this.scene.add(sky);

    // stars
    const rand = mulberry32(2024);
    const starPositions = new Float32Array(900 * 3);
    for (let i = 0; i < 900; i++) {
      const theta = rand() * Math.PI * 2;
      const phi = Math.acos(0.04 + rand() * 0.96);
      const r = 170;
      starPositions[i * 3] = r * Math.sin(phi) * Math.cos(theta);
      starPositions[i * 3 + 1] = r * Math.cos(phi);
      starPositions[i * 3 + 2] = r * Math.sin(phi) * Math.sin(theta);
    }
    const starGeo = new THREE.BufferGeometry();
    starGeo.setAttribute('position', new THREE.BufferAttribute(starPositions, 3));
    const stars = new THREE.Points(starGeo, new THREE.PointsMaterial({ color: 0xffffff, size: 1.7, sizeAttenuation: false, fog: false, transparent: true, opacity: 0.85, depthWrite: false }));
    this.scene.add(stars);

    // moon
    const moon = new THREE.Sprite(new THREE.SpriteMaterial({ map: this.glow, color: 0xcfdcff, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, fog: false, opacity: 0.95 }));
    moon.scale.setScalar(22);
    moon.position.set(-70, 95, -60);
    this.scene.add(moon);

    // lighting
    this.scene.add(new THREE.HemisphereLight(0x3a4d8a, 0x0e1320, 0.55));
    const moonLight = new THREE.DirectionalLight(0x9db6ff, 0.85);
    moonLight.position.set(-24, 40, 24);
    moonLight.castShadow = true;
    moonLight.shadow.mapSize.set(2048, 2048);
    moonLight.shadow.camera.left = -34;
    moonLight.shadow.camera.right = 34;
    moonLight.shadow.camera.top = 34;
    moonLight.shadow.camera.bottom = -34;
    moonLight.shadow.camera.near = 5;
    moonLight.shadow.camera.far = 120;
    moonLight.shadow.bias = -0.0006;
    moonLight.shadow.radius = 3;
    this.scene.add(moonLight);

    // dormant winter lawn
    const groundMat = new THREE.MeshStandardMaterial({ color: 0x8a7d5c, map: this.noise, roughness: 1 });
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(240, 240), groundMat);
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    this.scene.add(ground);

    // falling snow
    const count = 700;
    const flakePositions = new Float32Array(count * 3);
    this.flakeSpeeds = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      flakePositions[i * 3] = (rand() - 0.5) * 70;
      flakePositions[i * 3 + 1] = rand() * 22;
      flakePositions[i * 3 + 2] = (rand() - 0.5) * 70;
      this.flakeSpeeds[i] = 0.5 + rand() * 0.9;
    }
    const flakeGeo = new THREE.BufferGeometry();
    flakeGeo.setAttribute('position', new THREE.BufferAttribute(flakePositions, 3));
    this.flakes = new THREE.Points(
      flakeGeo,
      new THREE.PointsMaterial({ color: 0xffffff, size: 0.09, map: this.glow, transparent: true, opacity: 0.85, depthWrite: false })
    );
    this.flakes.frustumCulled = false;
    this.scene.add(this.flakes);
  }

  private buildAnchorFixtures(): void {
    for (const anchor of getEffectiveAnchorList()) {
      const fixture = buildFixture(anchor.fixtureMeshType, this.buildCtx, anchor, anchor.id, anchor.stripPoints, DEFAULT_STRIP_SEGMENTS_3D);
      this.placeFixture(fixture, { x: 0, y: 0, z: 0 });
      this.fixtures.set(anchor.id, fixture);
      this.fixtureGroup.add(fixture.root);
    }
  }

  private placeFixture(fixture: FixtureView, offset: Vec3): void {
    if (fixture.anchor.fixtureMeshType === 'strip') {
      fixture.root.position.set(offset.x, offset.y, offset.z);
    } else {
      fixture.root.position.set(
        fixture.anchor.position.x + offset.x,
        fixture.anchor.position.y + offset.y,
        fixture.anchor.position.z + offset.z
      );
    }
  }

  // -- public API ----------------------------------------------------------

  setPickEnabled(enabled: boolean): void {
    this.pickEnabled = enabled;
  }

  /** Pause/resume rendering (hidden tabs, off-screen canvases). */
  setActive(active: boolean): void {
    if (this.disposed || active === this.active) return;
    this.active = active;
    if (active) this.start();
    else this.stop();
  }

  getGarageSide(): GarageSide {
    return this.garageSide;
  }

  getMeshProfile(): MeshProfileId {
    return this.meshProfile;
  }

  hasCustomModel(): boolean {
    return this.customRoot !== null;
  }

  /** Swap the procedural house mesh when the selected house pack changes. */
  setMeshProfile(profile: MeshProfileId): void {
    if (profile === this.meshProfile || this.disposed) return;
    this.meshProfile = profile;
    if (this.customRoot) return; // keep custom GLTF until cleared
    this.layout.remove(this.houseGroup);
    disposeObject3D(this.houseGroup, this.sharedResources);
    this.houseGroup = buildHouse(this.glow, profile);
    this.layout.add(this.houseGroup);
    this.layout.add(this.fixtureGroup, this.waypointGroup);
    this.applyGarageSide();
  }

  setGarageSide(side: GarageSide): void {
    if (side === this.garageSide) return;
    const previousSign = this.layout.scale.x;
    this.garageSide = side;
    this.applyGarageSide();
    if (this.layout.scale.x !== previousSign) {
      // mirror the camera so the user keeps looking at the same fixtures
      this.camera.position.x *= -1;
      this.controls.target.x *= -1;
      this.cameraAnimation = null;
    }
    this.refreshSelection();
  }

  private applyGarageSide(): void {
    this.layout.scale.x = this.customRoot ? 1 : this.garageSide === 'right' ? 1 : -1;
    this.layout.updateMatrixWorld(true);
    this.reattachEdit();
  }

  setCameraPreset(id: CameraPresetId, animate = true): void {
    const preset = CAMERA_PRESETS.find(p => p.id === id);
    if (!preset) return;
    const sign = this.layout.scale.x;
    const toPos = new THREE.Vector3(preset.position.x * sign, preset.position.y, preset.position.z);
    const toTarget = new THREE.Vector3(preset.target.x * sign, preset.target.y, preset.target.z);
    // pull the camera back on narrow (phone portrait) viewports so the whole scene stays framed
    const cw = this.container.clientWidth;
    const ch = this.container.clientHeight;
    const aspect = cw > 0 && ch > 0 ? cw / ch : 1.6;
    if (aspect < 1.2) {
      const dolly = Math.min(1.8, 1 + (1.2 / aspect - 1) * 0.35);
      toPos.sub(toTarget).multiplyScalar(dolly).add(toTarget);
    }
    if (!animate) {
      this.camera.position.copy(toPos);
      this.controls.target.copy(toTarget);
      this.controls.update();
      this.cameraAnimation = null;
      return;
    }
    this.cameraAnimation = {
      fromPos: this.camera.position.clone(),
      toPos,
      fromTarget: this.controls.target.clone(),
      toTarget,
      start: performance.now(),
      duration: 900
    };
  }

  setLights(lights: Light[]): void {
    this.currentLights = lights;
    const placements = resolveLightPlacements(lights);

    for (const fixture of this.fixtures.values()) {
      fixture.lightIds.length = 0;
      this.placeFixture(fixture, { x: 0, y: 0, z: 0 });
    }
    this.lightFixture.clear();

    const wantedCustom = new Set<string>();
    const stripCounts = new Map<string, number>();

    for (const placement of placements) {
      const light = lights.find(l => l.id === placement.lightId);
      if (!light) continue;
      let fixture: FixtureView | undefined;

      if (placement.anchorId === CUSTOM_ANCHOR_ID) {
        const id = `custom:${placement.lightId}`;
        wantedCustom.add(id);
        const size = getAnchorOverride(id)?.size ?? (placement.fixtureMeshType === 'tree' ? 4.5 : 1);
        const signature = JSON.stringify([placement.fixtureMeshType, placement.position3d, placement.stripPoints3d, getSegmentCount3d(light), size]);
        if (this.customSignature.get(id) !== signature) {
          this.removeFixture(id);
          const syntheticAnchor: House3dAnchor = {
            id,
            label: light.name,
            fixtureMeshType: placement.fixtureMeshType,
            position: placement.position3d,
            stripPoints: placement.stripPoints3d,
            size
          };
          const created = buildFixture(placement.fixtureMeshType, this.buildCtx, syntheticAnchor, id, placement.stripPoints3d, getSegmentCount3d(light));
          this.placeFixture(created, { x: 0, y: 0, z: 0 });
          this.fixtures.set(id, created);
          this.fixtureGroup.add(created.root);
          this.customSignature.set(id, signature);
        }
        fixture = this.fixtures.get(id);
      } else {
        fixture = this.fixtures.get(placement.anchorId);
        if (fixture) {
          const anchor = fixture.anchor;
          this.placeFixture(fixture, {
            x: placement.position3d.x - anchor.position.x,
            y: placement.position3d.y - anchor.position.y,
            z: placement.position3d.z - anchor.position.z
          });
        }
      }

      if (fixture) {
        fixture.lightIds.push(placement.lightId);
        this.lightFixture.set(placement.lightId, fixture.id);
        if (fixture.anchor.fixtureMeshType === 'strip') {
          stripCounts.set(fixture.id, Math.max(stripCounts.get(fixture.id) ?? 0, getSegmentCount3d(light)));
        }
      }
    }

    for (const id of [...this.fixtures.keys()]) {
      if (id.startsWith('custom:') && !wantedCustom.has(id)) this.removeFixture(id);
    }

    // Extra items a light also drives (one plug, several trees). They only share its on/off look;
    // moving one never rewrites the light's own placement, so they are kept apart from lightIds.
    this.alsoLights.clear();
    for (const light of lights) {
      for (const anchorId of cleanAlsoAnchorIds(light.alsoAnchorIds, light.anchorId)) {
        if (!this.fixtures.has(anchorId)) continue;
        const list = this.alsoLights.get(anchorId) ?? [];
        list.push(light.id);
        this.alsoLights.set(anchorId, list);
      }
    }

    for (const fixture of this.fixtures.values()) {
      if (fixture.anchor.fixtureMeshType === 'strip') {
        fixture.setSegmentCount?.(stripCounts.get(fixture.id) ?? DEFAULT_STRIP_SEGMENTS_3D);
      }
    }

    this.applyStates(this.states);
    this.reattachEdit();
    this.refreshSelection();
  }

  private removeFixture(id: string): void {
    const fixture = this.fixtures.get(id);
    if (!fixture) return;
    this.fixtureGroup.remove(fixture.root);
    disposeObject3D(fixture.root, this.sharedResources);
    this.fixtures.delete(id);
    this.customSignature.delete(id);
  }

  /** Rebuild a preset fixture from a (possibly adjusted) anchor, keeping its lights. */
  private rebuildFixture(id: string, anchor: House3dAnchor): void {
    const old = this.fixtures.get(id);
    const lightIds = old ? [...old.lightIds] : [];
    if (old) {
      this.fixtureGroup.remove(old.root);
      disposeObject3D(old.root, this.sharedResources);
    }
    const created = buildFixture(anchor.fixtureMeshType, this.buildCtx, anchor, id, anchor.stripPoints, DEFAULT_STRIP_SEGMENTS_3D);
    created.lightIds.push(...lightIds);
    this.placeFixture(created, { x: 0, y: 0, z: 0 });
    this.fixtures.set(id, created);
    this.fixtureGroup.add(created.root);
  }

  // -- ✋ Move / Adjust ------------------------------------------------------

  setMoveMode(enabled: boolean): void {
    if (this.disposed || enabled === this.moveMode) return;
    this.moveMode = enabled;
    if (enabled) this.ensureTransform();
    else this.endEdit();
    this.refreshSelection();
    this.emitEditSelection();
  }

  isMoveMode(): boolean {
    return this.moveMode;
  }

  /** Grow (+1) or shrink (−1) the selected bush, tree, lamp post or lawn prop. */
  adjustEditSize(direction: 1 | -1): void {
    const fixture = this.editFixture();
    if (!fixture || !this.isResizable(fixture)) return;
    const isTree = fixture.anchor.fixtureMeshType === 'tree';
    const fallback = isTree ? (fixture.anchor.variant === 'deciduous' ? 8 : 4.6) : 1;
    const current = fixture.anchor.size ?? fallback;
    const [min, max] = isTree ? [2, 16] : [0.4, 3];
    const next = Math.round(Math.max(min, Math.min(max, current * (direction > 0 ? 1.15 : 1 / 1.15))) * 100) / 100;
    if (next === current) return;
    if (fixture.anchor.userAdded) updateUserAsset(fixture.id, { size: next });
    else setAnchorOverride(fixture.id, { size: next });
    if (!this.isCustom(fixture)) this.rebuildFixture(fixture.id, { ...fixture.anchor, size: next });
    this.setLights(this.currentLights);
  }

  /** ➕ Spawn a new asset near the front of the house and grab it with the gizmo. False at the limit. */
  addAsset(kind: House3dAssetKind): boolean {
    if (this.disposed) return false;
    const asset = spawnUserAsset(kind);
    if (!asset) return false;
    this.selectNewAsset(asset.id);
    return true;
  }

  /** ⧉ Clone the selected fixture (built-in, custom or added) as a new asset 1.2 m to the right. */
  duplicateEditItem(): boolean {
    const fixture = this.editFixture();
    if (!fixture || this.transform?.dragging) return false;
    const p = fixture.root.position;
    const offset = this.isStrip(fixture) ? p : new THREE.Vector3();
    const position = this.isStrip(fixture) ? fixture.anchor.position : { x: p.x, y: p.y, z: p.z };
    const points = fixture.getPoints?.().map(q => ({ x: q.x + offset.x, y: q.y + offset.y, z: q.z + offset.z }));
    const clone = duplicateAsUserAsset(fixture.anchor, position, points);
    if (!clone) return false;
    this.selectNewAsset(clone.id);
    return true;
  }

  /** ✏️ Rename the selected user-added asset. */
  renameEditItem(name: string): boolean {
    const fixture = this.editFixture();
    const label = cleanAssetLabel(name);
    if (!fixture?.anchor.userAdded || !label) return false;
    const updated = updateUserAsset(fixture.id, { label });
    if (!updated) return false;
    fixture.anchor = { ...fixture.anchor, label: updated.label };
    this.emitEditSelection();
    return true;
  }

  /** 🗑 Delete the selected user-added asset; lights placed on it go back to auto placement. */
  deleteEditItem(): boolean {
    const fixture = this.editFixture();
    if (!fixture?.anchor.userAdded || this.transform?.dragging) return false;
    const id = fixture.id;
    removeUserAsset(id);
    clearAnchorOverride(id);
    this.endEdit();
    this.reconcileAnchors();
    this.options.onAssetRemoved?.(id);
    this.setLights(this.currentLights);
    return true;
  }

  userAssetCount(): number {
    return loadUserAssets().length;
  }

  private selectNewAsset(id: string): void {
    this.reconcileAnchors();
    this.setLights(this.currentLights);
    if (!this.moveMode) {
      this.moveMode = true;
      this.ensureTransform();
    }
    const fixture = this.fixtures.get(id);
    if (fixture) this.beginEdit(fixture, null);
  }

  /**
   * Bring the preset/user-asset fixtures in line with the effective anchor list: build new ones,
   * drop deleted ones and rebuild those whose geometry changed. Custom (`custom:`) fixtures are
   * managed by `setLights`.
   */
  private reconcileAnchors(): void {
    const wanted = getEffectiveAnchorList();
    const wantedIds = new Set(wanted.map(a => a.id));
    for (const id of [...this.fixtures.keys()]) {
      if (id.startsWith('custom:') || wantedIds.has(id)) continue;
      if (this.editFixtureId === id) this.endEdit();
      this.removeFixture(id);
    }
    const shape = (a: House3dAnchor) => JSON.stringify([a.fixtureMeshType, a.stripPoints ?? null, a.size ?? null, a.variant ?? null]);
    for (const anchor of wanted) {
      const fixture = this.fixtures.get(anchor.id);
      if (!fixture || shape(fixture.anchor) !== shape(anchor)) this.rebuildFixture(anchor.id, anchor);
      else fixture.anchor = anchor;
    }
  }

  /** Insert a waypoint after the selected one (or into the longest segment). */
  addEditBend(): void {
    const fixture = this.editFixture();
    const points = fixture?.getPoints?.();
    if (!fixture || !points || points.length >= 32) return;
    let start = 0;
    if (this.editPointIndex !== null) {
      start = Math.min(this.editPointIndex, points.length - 2);
    } else {
      let longest = -1;
      for (let i = 0; i < points.length - 1; i++) {
        const length = vec(points[i]).distanceTo(vec(points[i + 1]));
        if (length > longest) {
          longest = length;
          start = i;
        }
      }
    }
    const a = points[start];
    const b = points[start + 1];
    points.splice(start + 1, 0, { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, z: (a.z + b.z) / 2 });
    fixture.setPoints?.(points);
    this.editPointIndex = start + 1;
    this.commitEdit();
  }

  /** Remove the selected waypoint (strips keep at least two points). */
  removeEditBend(): void {
    const fixture = this.editFixture();
    const points = fixture?.getPoints?.();
    if (!fixture || !points || points.length <= 2 || this.editPointIndex === null) return;
    points.splice(this.editPointIndex, 1);
    fixture.setPoints?.(points);
    this.editPointIndex = Math.min(this.editPointIndex, points.length - 1);
    this.commitEdit();
  }

  /** Put the selected fixture back where the built-in house has it. */
  resetEditItem(): void {
    const fixture = this.editFixture();
    if (!fixture) return;
    clearAnchorOverride(fixture.id);
    if (!this.isCustom(fixture)) this.restorePreset(fixture.id);
    this.setLights(this.currentLights);
  }

  /**
   * Drop every saved adjustment (all built-in fixtures, every size). With `removeAssets`, the
   * ➕ added assets are deleted too (their lights go back to auto placement).
   */
  resetAllAdjustments(removeAssets = false): void {
    const adjusted = Object.keys(loadAnchorOverrides());
    clearAllAnchorOverrides();
    const removed = removeAssets ? clearUserAssets() : [];
    if (this.editFixtureId && removed.includes(this.editFixtureId)) this.endEdit();
    for (const id of adjusted) {
      if (HOUSE_3D_ANCHORS[id] && this.fixtures.has(id)) this.restorePreset(id);
    }
    this.reconcileAnchors();
    removed.forEach(id => this.options.onAssetRemoved?.(id));
    this.setLights(this.currentLights);
  }

  /** Re-read adjustments and added assets saved by another tab (designer ↔ kiosk) or a loaded show. */
  reloadAdjustments(): void {
    if (this.disposed || this.transform?.dragging) return;
    reloadAnchorOverrides();
    reloadUserAssets();
    this.reconcileAnchors();
    this.setLights(this.currentLights);
  }

  private restorePreset(id: string): void {
    const base = HOUSE_3D_ANCHORS[id];
    this.rebuildFixture(id, base);
    const fixture = this.fixtures.get(id);
    if (fixture && fixture.lightIds.length > 0) {
      this.options.onAdjust?.({
        anchorId: id,
        lightIds: [...fixture.lightIds],
        position3d: { ...base.position },
        stripPoints3d: base.stripPoints?.map(p => ({ ...p }))
      });
    }
  }

  private editFixture(): FixtureView | undefined {
    return this.editFixtureId ? this.fixtures.get(this.editFixtureId) : undefined;
  }

  private isCustom(fixture: FixtureView): boolean {
    return fixture.id.startsWith('custom:');
  }

  private isResizable(fixture: FixtureView): boolean {
    return RESIZABLE_TYPES.has(fixture.anchor.fixtureMeshType);
  }

  private isStrip(fixture: FixtureView): boolean {
    return fixture.anchor.fixtureMeshType === 'strip' && !!fixture.getPoints;
  }

  private ensureTransform(): TransformControls {
    if (this.transform) return this.transform;
    const transform = new TransformControls(this.camera, this.renderer.domElement);
    transform.setMode('translate');
    transform.setSize(0.85);
    transform.addEventListener('dragging-changed', event => {
      this.controls.enabled = !event.value;
      if (event.value) this.dragStart = this.editSnapshot();
      else if (this.editSnapshot() !== this.dragStart) this.commitEdit();
    });
    transform.addEventListener('objectChange', this.onProxyMoved);
    this.transformHelper = transform.getHelper();
    this.scene.add(this.transformHelper);
    this.transform = transform;
    return transform;
  }

  private editSnapshot(): string {
    const fixture = this.editFixture();
    if (!fixture) return '';
    return JSON.stringify([fixture.root.position.toArray(), fixture.getPoints?.()]);
  }

  private beginEdit(fixture: FixtureView, pointIndex: number | null): void {
    this.editFixtureId = fixture.id;
    this.editPointIndex = this.isStrip(fixture) ? pointIndex : null;
    this.syncWaypoints();
    this.attachProxy();
    this.refreshSelection();
    this.emitEditSelection();
  }

  private endEdit(): void {
    this.editFixtureId = null;
    this.editPointIndex = null;
    this.transform?.detach();
    this.controls.enabled = true;
    this.syncWaypoints();
    this.refreshSelection();
    this.emitEditSelection();
  }

  /** Re-bind the gizmo after fixtures were rebuilt or the layout was mirrored. */
  private reattachEdit(): void {
    if (!this.editFixtureId || this.transform?.dragging) return;
    const fixture = this.editFixture();
    if (!fixture) {
      this.endEdit();
      return;
    }
    const count = fixture.getPoints?.().length ?? 0;
    if (this.editPointIndex !== null && this.editPointIndex >= count) this.editPointIndex = count > 0 ? count - 1 : null;
    this.syncWaypoints();
    this.attachProxy();
    this.emitEditSelection();
  }

  /** Layout-space position the gizmo should sit on: the picked strip point, the strip centre, or the fixture. */
  private editLocalPosition(fixture: FixtureView): THREE.Vector3 | null {
    if (!this.isStrip(fixture)) return fixture.root.position.clone();
    const points = fixture.getPoints?.() ?? [];
    const point = this.editPointIndex !== null ? points[this.editPointIndex] : undefined;
    if (point) return vec(point).add(fixture.root.position);
    return points.length > 0 ? stripCentroid(points).add(fixture.root.position) : null;
  }

  private attachProxy(): void {
    const fixture = this.editFixture();
    const local = fixture ? this.editLocalPosition(fixture) : null;
    if (!local) {
      this.transform?.detach();
      return;
    }
    this.layout.updateMatrixWorld(true);
    this.editProxy.position.copy(this.layout.localToWorld(local));
    this.editProxy.updateMatrixWorld(true);
    this.ensureTransform().attach(this.editProxy);
  }

  private onProxyMoved = (): void => {
    const fixture = this.editFixture();
    if (!fixture) return;
    this.layout.updateMatrixWorld(true);
    const local = this.layout.worldToLocal(this.editProxy.position.clone());
    if (this.isStrip(fixture) && this.editPointIndex !== null) {
      const points = fixture.getPoints?.() ?? [];
      if (!points[this.editPointIndex]) return;
      points[this.editPointIndex] = {
        x: local.x - fixture.root.position.x,
        y: local.y - fixture.root.position.y,
        z: local.z - fixture.root.position.z
      };
      fixture.setPoints?.(points);
      this.positionWaypoints(fixture);
    } else if (this.isStrip(fixture)) {
      // no point picked: the whole strip follows the gizmo at its centre
      fixture.root.position.copy(local.sub(stripCentroid(fixture.getPoints?.() ?? [])));
      this.positionWaypoints(fixture);
    } else {
      fixture.root.position.copy(local);
    }
    this.refreshSelection();
  };

  /** Persist the edited fixture and tell the host which lights moved with it. */
  private commitEdit(): void {
    const fixture = this.editFixture();
    if (!fixture) return;
    const round = (n: number) => Math.round(n * 1000) / 1000;
    const custom = this.isCustom(fixture);
    const adjustment: HouseAdjustment = { anchorId: custom ? CUSTOM_ANCHOR_ID : fixture.id, lightIds: [...fixture.lightIds] };

    if (this.isStrip(fixture)) {
      const offset = fixture.root.position;
      const points = (fixture.getPoints?.() ?? []).map(p => ({ x: round(p.x + offset.x), y: round(p.y + offset.y), z: round(p.z + offset.z) }));
      fixture.root.position.set(0, 0, 0);
      fixture.setPoints?.(points);
      if (fixture.anchor.userAdded) {
        const c = stripCentroid(points);
        const position = { x: round(c.x), y: round(c.y), z: round(c.z) };
        fixture.anchor = { ...fixture.anchor, position, stripPoints: points };
        updateUserAsset(fixture.id, { position, stripPoints: points });
      } else {
        fixture.anchor = { ...fixture.anchor, stripPoints: points };
        if (!custom) setAnchorOverride(fixture.id, { stripPoints: points });
      }
      adjustment.position3d = { ...fixture.anchor.position };
      adjustment.stripPoints3d = points.map(p => ({ ...p }));
    } else {
      const p = fixture.root.position;
      const position = { x: round(p.x), y: round(p.y), z: round(p.z) };
      fixture.anchor = { ...fixture.anchor, position };
      if (fixture.anchor.userAdded) updateUserAsset(fixture.id, { position });
      else if (!custom) setAnchorOverride(fixture.id, { position });
      adjustment.position3d = { ...position };
    }

    this.syncWaypoints();
    this.attachProxy();
    this.refreshSelection();
    this.emitEditSelection();
    if (adjustment.lightIds.length > 0) this.options.onAdjust?.(adjustment);
  }

  private syncWaypoints(): void {
    this.waypointGroup.clear();
    const fixture = this.moveMode ? this.editFixture() : undefined;
    if (!fixture || !this.isStrip(fixture)) return;
    const points = fixture.getPoints?.() ?? [];
    points.forEach((point, index) => {
      const sphere = new THREE.Mesh(this.waypointGeometry, index === this.editPointIndex ? this.waypointActiveMaterial : this.waypointMaterial);
      sphere.position.copy(vec(point).add(fixture.root.position));
      sphere.renderOrder = 20;
      sphere.userData.waypointIndex = index;
      this.waypointGroup.add(sphere);
    });
  }

  private positionWaypoints(fixture: FixtureView): void {
    const points = fixture.getPoints?.() ?? [];
    this.waypointGroup.children.forEach((sphere, index) => {
      const point = points[index];
      if (point) sphere.position.copy(vec(point).add(fixture.root.position));
    });
  }

  private emitEditSelection(): void {
    const fixture = this.moveMode ? this.editFixture() : undefined;
    if (!fixture) {
      this.options.onEditSelection?.(null);
      return;
    }
    const custom = this.isCustom(fixture);
    this.options.onEditSelection?.({
      fixtureId: fixture.id,
      label: fixture.anchor.label,
      fixtureMeshType: fixture.anchor.fixtureMeshType,
      custom,
      resizable: this.isResizable(fixture),
      pointIndex: this.editPointIndex,
      pointCount: fixture.getPoints?.().length ?? 0,
      overridden: !fixture.anchor.userAdded && !!getAnchorOverride(fixture.id),
      userAdded: !!fixture.anchor.userAdded
    });
  }

  setStates(states: Light3dStates): void {
    this.states = states;
    this.applyStates(states);
  }

  private applyStates(states: Light3dStates): void {
    for (const fixture of this.fixtures.values()) {
      let chosen: Light3dState | undefined;
      const also = this.alsoLights.get(fixture.id);
      for (const lightId of also ? [...fixture.lightIds, ...also] : fixture.lightIds) {
        const s = states[lightId];
        if (s && s.isOn && s.brightness > 0 && (!chosen || s.brightness > chosen.brightness)) chosen = s;
      }
      if (!chosen && fixture.lightIds.length === 0 && !also) {
        const s = states[`anchor:${fixture.anchor.id}`];
        if (s && s.isOn && s.brightness > 0) chosen = s;
      }
      fixture.setState(
        chosen
          ? { color: chosen.color, level: clamp01(chosen.brightness / 100), segmentColors: chosen.segmentColors }
          : null
      );
    }
  }

  setSelectedLight(lightId: string | null): void {
    this.selectedLightId = lightId;
    this.refreshSelection();
  }

  private refreshSelection(): void {
    const fixtureId = this.moveMode
      ? this.editFixtureId ?? undefined
      : this.selectedLightId
        ? this.lightFixture.get(this.selectedLightId)
        : undefined;
    const fixture = fixtureId ? this.fixtures.get(fixtureId) : undefined;
    if (!fixture) {
      this.selectionHelper.visible = false;
      return;
    }
    this.layout.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(fixture.root);
    if (box.isEmpty()) {
      this.selectionHelper.visible = false;
      return;
    }
    box.expandByScalar(0.18);
    this.selectionHelper.box.copy(box);
    this.selectionHelper.visible = true;
  }

  /** Replace the procedural house with a user supplied .glb/.gltf model. */
  async loadCustomModel(file: File): Promise<void> {
    const isGltf = file.name.toLowerCase().endsWith('.gltf');
    const data = isGltf ? await file.text() : await file.arrayBuffer();
    // a .gltf may reference buffers/textures by URL; only embedded resources are allowed, so a
    // model file can never make the browser fetch from the network
    const blocked: string[] = [];
    const manager = new THREE.LoadingManager();
    manager.setURLModifier(url => {
      if (/^(blob|data):/i.test(url)) return url;
      blocked.push(url);
      return 'data:,';
    });
    const loader = new GLTFLoader(manager);
    const gltf = await new Promise<{ scene: THREE.Group }>((resolve, reject) => {
      loader.parse(data, '', result => resolve(result as { scene: THREE.Group }), error => reject(error));
    }).catch(error => {
      if (blocked.length > 0) throw new Error('the model references external files, which are not loaded');
      throw error;
    });
    if (blocked.length > 0) {
      disposeObject3D(gltf.scene);
      throw new Error('the model references external files, which are not loaded');
    }
    if (this.disposed) {
      disposeObject3D(gltf.scene);
      return;
    }

    this.clearCustomModel();
    const model = gltf.scene;
    model.traverse(obj => {
      const mesh = obj as THREE.Mesh;
      if (mesh.isMesh) {
        mesh.castShadow = true;
        mesh.receiveShadow = true;
      }
    });
    let box = new THREE.Box3().setFromObject(model);
    const size = box.getSize(new THREE.Vector3());
    const footprint = Math.max(size.x, size.z, 0.001);
    model.scale.multiplyScalar(MODEL_FOOTPRINT_METRES / footprint);
    box = new THREE.Box3().setFromObject(model);
    const center = box.getCenter(new THREE.Vector3());
    model.position.set(0.6 - center.x, -box.min.y, -3.2 - center.z);

    const root = new THREE.Group();
    root.add(model);
    this.scene.add(root);
    this.customRoot = root;
    this.houseGroup.visible = false;
    this.applyGarageSide();
    this.refreshSelection();
  }

  /** Switch back to the procedural split-level house. */
  useProceduralHouse(): void {
    this.clearCustomModel();
    this.houseGroup.visible = true;
    this.applyGarageSide();
    this.refreshSelection();
  }

  private clearCustomModel(): void {
    if (!this.customRoot) return;
    this.scene.remove(this.customRoot);
    disposeObject3D(this.customRoot);
    this.customRoot = null;
  }

  // -- picking -------------------------------------------------------------

  private pickables(): THREE.Object3D[] {
    const list: THREE.Object3D[] = [];
    for (const fixture of this.fixtures.values()) list.push(...fixture.pickables);
    return list;
  }

  private setRay(event: PointerEvent): boolean {
    const rect = this.renderer.domElement.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return false;
    this.pointer.set(((event.clientX - rect.left) / rect.width) * 2 - 1, -((event.clientY - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    this.layout.updateMatrixWorld(true);
    return true;
  }

  private raycastFixture(event: PointerEvent): FixtureView | null {
    if (!this.setRay(event)) return null;
    const hits = this.raycaster.intersectObjects(this.pickables(), false);
    const id = hits.find(h => h.object.userData.fixtureId)?.object.userData.fixtureId as string | undefined;
    return id ? this.fixtures.get(id) ?? null : null;
  }

  private raycastWaypoint(event: PointerEvent): number | null {
    if (this.waypointGroup.children.length === 0 || !this.setRay(event)) return null;
    const hit = this.raycaster.intersectObjects(this.waypointGroup.children, false)[0];
    return hit ? (hit.object.userData.waypointIndex as number) : null;
  }

  private onPointerDown = (event: PointerEvent): void => {
    this.downAt = { x: event.clientX, y: event.clientY, time: performance.now() };
  };

  private onPointerUp = (event: PointerEvent): void => {
    const down = this.downAt;
    this.downAt = null;
    if (!down) return;
    const moved = Math.hypot(event.clientX - down.x, event.clientY - down.y);
    const isClick = moved <= 5 && performance.now() - down.time <= 600;

    if (this.moveMode) {
      // a gizmo drag or gizmo click is not a selection click
      if (!isClick || this.transform?.dragging || (this.transform && this.transform.axis !== null)) return;
      const waypoint = this.raycastWaypoint(event);
      const editing = this.editFixture();
      if (waypoint !== null && editing) {
        this.beginEdit(editing, waypoint);
        return;
      }
      const target = this.raycastFixture(event);
      if (target) this.beginEdit(target, target.id === this.editFixtureId ? this.editPointIndex : null);
      else this.endEdit();
      return;
    }

    if (!this.pickEnabled || !isClick) return;
    const fixture = this.raycastFixture(event);
    if (!fixture) return;
    this.options.onPick?.({
      fixtureId: fixture.id,
      anchorId: fixture.id.startsWith('custom:') ? CUSTOM_ANCHOR_ID : fixture.anchor.id,
      label: fixture.anchor.label,
      lightIds: [...fixture.lightIds]
    });
  };

  private onPointerMove = (event: PointerEvent): void => {
    if (event.buttons !== 0) {
      if (this.lastHoverId) {
        this.lastHoverId = null;
        this.options.onHover?.(null);
      }
      return;
    }
    this.pendingHover = event;
    if (this.hoverRaf) return;
    this.hoverRaf = requestAnimationFrame(() => {
      this.hoverRaf = 0;
      const e = this.pendingHover;
      this.pendingHover = null;
      if (!e || this.disposed) return;
      const fixture = this.raycastFixture(e);
      this.lastHoverId = fixture?.id ?? null;
      this.renderer.domElement.style.cursor = fixture && (this.pickEnabled || this.moveMode) ? 'pointer' : 'grab';
      this.options.onHover?.(fixture
        ? { label: fixture.anchor.label, lightIds: [...new Set([...fixture.lightIds, ...(this.alsoLights.get(fixture.id) ?? [])])], clientX: e.clientX, clientY: e.clientY }
        : null);
    });
  };

  private onPointerLeave = (): void => {
    this.lastHoverId = null;
    this.options.onHover?.(null);
  };

  // -- loop ----------------------------------------------------------------

  private resize(): void {
    const width = this.container.clientWidth;
    const height = this.container.clientHeight;
    if (width === 0 || height === 0) return;
    this.renderer.setSize(width, height, false);
    const aspect = width / height;
    this.camera.aspect = aspect;
    // widen the field of view on portrait/phone viewports so the whole house stays framed
    this.camera.fov = aspect >= 1.2 ? 45 : Math.min(78, 45 * (1.2 / aspect));
    this.camera.updateProjectionMatrix();
  }

  private start(): void {
    if (this.raf || this.disposed) return;
    this.lastFrame = performance.now();
    this.raf = requestAnimationFrame(this.frame);
  }

  private stop(): void {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  private frame = (now: number): void => {
    this.raf = 0;
    if (this.disposed || !this.active) return;
    this.raf = requestAnimationFrame(this.frame);

    const dt = Math.min(0.1, (now - this.lastFrame) / 1000);
    this.lastFrame = now;
    const time = now / 1000;

    if (this.cameraAnimation) {
      const a = this.cameraAnimation;
      const t = clamp01((now - a.start) / a.duration);
      const eased = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
      this.camera.position.lerpVectors(a.fromPos, a.toPos, eased);
      this.controls.target.lerpVectors(a.fromTarget, a.toTarget, eased);
      if (t >= 1) this.cameraAnimation = null;
    }
    this.controls.update();

    if (this.flakes) {
      const attr = this.flakes.geometry.getAttribute('position') as THREE.BufferAttribute;
      const arr = attr.array as Float32Array;
      for (let i = 0; i < this.flakeSpeeds.length; i++) {
        arr[i * 3 + 1] -= this.flakeSpeeds[i] * dt;
        arr[i * 3] += Math.sin(time * 0.6 + i) * 0.12 * dt;
        if (arr[i * 3 + 1] < 0) arr[i * 3 + 1] = 22;
      }
      attr.needsUpdate = true;
    }

    for (const fixture of this.fixtures.values()) fixture.tick(time);
    this.renderer.render(this.scene, this.camera);
  };

  /** Release every GPU resource and listener. Safe to call once on unmount. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stop();
    if (this.hoverRaf) cancelAnimationFrame(this.hoverRaf);
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;

    const canvas = this.renderer.domElement;
    canvas.removeEventListener('pointerdown', this.onPointerDown);
    canvas.removeEventListener('pointerup', this.onPointerUp);
    canvas.removeEventListener('pointermove', this.onPointerMove);
    canvas.removeEventListener('pointerleave', this.onPointerLeave);

    this.controls.dispose();
    if (this.transform) {
      this.transform.detach();
      this.transform.dispose();
      if (this.transformHelper) this.scene.remove(this.transformHelper);
      this.transform = null;
      this.transformHelper = null;
    }
    this.waypointGroup.clear();
    this.waypointGeometry.dispose();
    this.waypointMaterial.dispose();
    this.waypointActiveMaterial.dispose();
    this.clearCustomModel();
    this.fixtures.clear();
    disposeObject3D(this.scene);
    this.selectionHelper.dispose();
    this.glow.dispose();
    this.noise.dispose();
    this.buildCtx.iron.dispose();
    this.scene.clear();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    canvas.remove();
  }
}
