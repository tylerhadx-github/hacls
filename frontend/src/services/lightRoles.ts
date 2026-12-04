import type { FixtureMeshType, Light } from '../types/models';
import { LightType } from '../types/models';
import { HIDDEN_ANCHOR_ID, resolveLightPlacements } from './houseAnchors3d';

/** What a light can do: switch only, any colour, or a pixel strip with moving patterns. */
export type LightCapability = 'on_off' | 'color' | 'strip' | 'white_strip';

/** Where it is in the scene, so lights in the same place move together. */
export type LightZone = 'roofline' | 'ground' | 'backyard' | 'plants' | 'accents' | 'figures';

export interface LightRole {
  light: Light;
  capability: LightCapability;
  zone: LightZone;
  /** Left-to-right position in the scene (metres); used for chases and mirrored pairs. */
  order: number;
}

const capabilityOf = (light: Light): LightCapability => {
  switch (light.type) {
    case LightType.GeenioSocket:
      return 'on_off';
    case LightType.GoveeStrip:
      return 'strip';
    case LightType.GoveeStripWhite:
      return 'white_strip';
    default:
      return 'color';
  }
};

const zoneOf = (mesh: FixtureMeshType | undefined, anchorId: string | undefined, capability: LightCapability): LightZone => {
  if (anchorId?.includes('backyard') || anchorId?.includes('patio')) return 'backyard';
  switch (mesh) {
    case 'strip':
      return anchorId?.includes('underglow') ? 'ground' : 'roofline';
    case 'tree':
    case 'bush':
      return 'plants';
    case 'deer':
    case 'snowman':
      return 'figures';
    case 'sconce':
    case 'lamp_post':
    case 'flood':
    case 'window':
      return 'accents';
    default:
      return capability === 'on_off' ? 'plants' : capability === 'color' ? 'accents' : 'roofline';
  }
};

/** Describe every light by capability, zone and left-to-right order. Pure; uses the same placement as the 3D view. */
export function classifyLights(lights: Light[]): LightRole[] {
  const placements = new Map(resolveLightPlacements(lights).map(p => [p.lightId, p]));
  return lights.map((light, index) => {
    const capability = capabilityOf(light);
    const placement = placements.get(light.id);
    const placed = placement && placement.anchorId !== HIDDEN_ANCHOR_ID ? placement : undefined;
    return {
      light,
      capability,
      zone: zoneOf(placed?.fixtureMeshType ?? light.fixtureMeshType, placed?.anchorId ?? light.anchorId, capability),
      order: placed?.position3d.x ?? index
    };
  });
}
