/**
 * Producers of `Light3dStates` for the 3D house: an animated holiday demo and a
 * converter from Home Assistant entity states. Pure (no three.js, no network).
 */
import type { Light } from '../types/models';
import {
  DEFAULT_STRIP_SEGMENTS_3D,
  getEffectiveAnchorList,
  resolveLightPlacements,
  type Light3dState,
  type Light3dStates,
  type RGB
} from './houseAnchors3d';
import type { HomeAssistantState } from './homeAssistantService';

const RED: RGB = { r: 255, g: 30, b: 30 };
const GREEN: RGB = { r: 20, g: 220, b: 70 };
const WHITE: RGB = { r: 255, g: 245, b: 225 };
const GOLD: RGB = { r: 255, g: 180, b: 40 };
const ICE: RGB = { r: 130, g: 190, b: 255 };
const WARM_WHITE: RGB = { r: 255, g: 214, b: 170 };
const HOLIDAY: RGB[] = [RED, GREEN, WHITE, GOLD];

const scale = (c: RGB, k: number): RGB => ({ r: c.r * k, g: c.g * k, b: c.b * k });
const mix = (a: RGB, b: RGB, t: number): RGB => ({
  r: a.r + (b.r - a.r) * t,
  g: a.g + (b.g - a.g) * t,
  b: a.b + (b.b - a.b) * t
});

const paletteAt = (palette: RGB[], position: number): RGB => {
  const wrapped = ((position % palette.length) + palette.length) % palette.length;
  const i = Math.floor(wrapped);
  return mix(palette[i], palette[(i + 1) % palette.length], wrapped - i);
};

const stripFrame = (kind: number, count: number, time: number, offset: number): RGB[] => {
  const out: RGB[] = [];
  for (let i = 0; i < count; i++) {
    switch (kind % 4) {
      case 0: {
        // scrolling red/green chase
        const phase = (i / count) * 2 - time * 0.9 + offset;
        out.push(paletteAt([RED, RED, GREEN, GREEN, WHITE, GREEN, GREEN, RED], phase * 4));
        break;
      }
      case 1: {
        // wave
        const wave = 0.5 + 0.5 * Math.sin((i / count) * Math.PI * 4 - time * 3 + offset);
        out.push(mix(scale(ICE, 0.15), WHITE, wave));
        break;
      }
      case 2: {
        // every other, swapping
        const flip = Math.floor(time * 1.6 + offset) % 2;
        out.push((i + flip) % 2 === 0 ? RED : GREEN);
        break;
      }
      default: {
        // piano keys
        const head = Math.floor(time * 7 + offset * 5) % count;
        const age = (head - i + count) % count;
        out.push(age < 5 ? scale(GOLD, 1 - age / 5) : scale(WHITE, 0.08));
      }
    }
  }
  return out;
};

const STRIP_IDS = ['garage_strip', 'roof_strip', 'underglow_strip', 'backyard_strip'];

/**
 * Animated holiday showcase across every house fixture. Emits a state per anchor
 * (`anchor:<id>`) and, for configured lights, per light id so both paths animate.
 */
export function buildDemoLightStates(timeSeconds: number, lights: Light[] = []): Light3dStates {
  const states: Light3dStates = {};
  const kind = Math.floor(timeSeconds / 9);

  getEffectiveAnchorList().forEach((anchor, index) => {
    let state: Light3dState;
    if (anchor.fixtureMeshType === 'strip') {
      const presetIndex = STRIP_IDS.indexOf(anchor.id);
      const stripIndex = presetIndex >= 0 ? presetIndex : index;
      const colors = stripFrame(kind + stripIndex, DEFAULT_STRIP_SEGMENTS_3D, timeSeconds, stripIndex * 0.37);
      state = { color: WHITE, brightness: 100, isOn: true, segmentColors: colors };
    } else if (anchor.fixtureMeshType === 'tree' || anchor.fixtureMeshType === 'bush') {
      const color = paletteAt(HOLIDAY, timeSeconds * 0.55 + index * 0.9);
      state = { color, brightness: 90, isOn: true };
    } else if (anchor.fixtureMeshType === 'window') {
      // windows are not smart lights: they stay dark in the demo too
      state = { color: GOLD, brightness: 0, isOn: false };
    } else if (anchor.fixtureMeshType === 'lamp_post') {
      state = { color: WHITE, brightness: 85 + 10 * Math.sin(timeSeconds * 0.8), isOn: true };
    } else if (anchor.fixtureMeshType === 'deer') {
      // warm white with a slow gold shimmer
      state = { color: mix(WARM_WHITE, GOLD, 0.5 + 0.5 * Math.sin(timeSeconds * 0.9 + index)), brightness: 90, isOn: true };
    } else if (anchor.fixtureMeshType === 'snowman') {
      // icy blue fading to warm white
      state = { color: mix(ICE, WARM_WHITE, 0.5 + 0.5 * Math.sin(timeSeconds * 0.7 + index)), brightness: 85, isOn: true };
    } else {
      // sconces alternate red/green
      const flip = Math.floor(timeSeconds / 1.5 + index) % 2;
      state = { color: flip ? GREEN : RED, brightness: 88, isOn: true };
    }
    states[`anchor:${anchor.id}`] = state;
  });

  if (lights.length > 0) {
    for (const placement of resolveLightPlacements(lights)) {
      const state = states[`anchor:${placement.anchorId}`];
      if (state) states[placement.lightId] = state;
    }
  }
  return states;
}

/** Convert one Home Assistant `light.*` / `switch.*` state into a display state. */
export function haStateToLight3dState(state: HomeAssistantState | undefined): Light3dState {
  if (!state || state.state !== 'on') {
    return { color: { r: 0, g: 0, b: 0 }, brightness: 0, isOn: false };
  }
  const attrs = state.attributes ?? {};
  const rgb = attrs.rgb_color;
  const color: RGB =
    Array.isArray(rgb) && rgb.length >= 3 && rgb.every((v: unknown) => typeof v === 'number')
      ? { r: rgb[0], g: rgb[1], b: rgb[2] }
      : WARM_WHITE;
  const brightness = typeof attrs.brightness === 'number'
    ? Math.max(0, Math.min(100, (attrs.brightness / 255) * 100))
    : 100;
  return { color, brightness, isOn: brightness > 0 };
}

/** Build per-light states from a full `/states` payload. Lights missing from HA stay off. */
export function haStatesToLight3dStates(lights: Light[], haStates: HomeAssistantState[]): Light3dStates {
  const byEntity = new Map(haStates.map(s => [s.entity_id, s]));
  const result: Light3dStates = {};
  for (const light of lights) {
    result[light.id] = haStateToLight3dState(byEntity.get(light.entityId));
  }
  return result;
}
