import type { Light } from '../types/models';
import { GlobalEffectType } from '../types/models';

export interface CanvasSize {
  width: number;
  height: number;
}

export interface LightWithPosition extends Light {
  position: { x: number; y: number };
}

/**
 * Get the center point of the canvas
 */
export function getCanvasCenter(canvasSize: CanvasSize): { x: number; y: number } {
  return {
    x: canvasSize.width / 2,
    y: canvasSize.height / 2
  };
}

/**
 * Get lights sorted by Y position (top to bottom)
 */
export function getTopLights(lights: Light[], _canvasSize: CanvasSize): Light[] {
  return [...lights].sort((a, b) => a.position.y - b.position.y);
}

/**
 * Get lights sorted by Y position (bottom to top)
 */
export function getBottomLights(lights: Light[], _canvasSize: CanvasSize): Light[] {
  return [...lights].sort((a, b) => b.position.y - a.position.y);
}

/**
 * Get lights sorted by X position (left to right)
 */
export function getLeftLights(lights: Light[], _canvasSize: CanvasSize): Light[] {
  return [...lights].sort((a, b) => a.position.x - b.position.x);
}

/**
 * Get lights sorted by X position (right to left)
 */
export function getRightLights(lights: Light[], _canvasSize: CanvasSize): Light[] {
  return [...lights].sort((a, b) => b.position.x - a.position.x);
}

/**
 * Calculate distance from center for a light
 */
export function getDistanceFromCenter(light: Light, canvasSize: CanvasSize): number {
  const center = getCanvasCenter(canvasSize);
  const dx = light.position.x - center.x;
  const dy = light.position.y - center.y;
  return Math.sqrt(dx * dx + dy * dy);
}

/**
 * Calculate angle from center for a light (in radians, 0 = right, counter-clockwise)
 */
export function getAngleFromCenter(light: Light, canvasSize: CanvasSize): number {
  const center = getCanvasCenter(canvasSize);
  const dx = light.position.x - center.x;
  const dy = light.position.y - center.y;
  return Math.atan2(dy, dx);
}

/**
 * Get lights sorted by distance from center
 */
export function getLightsByDistance(
  lights: Light[],
  canvasSize: CanvasSize,
  reverse: boolean = false
): Light[] {
  const sorted = [...lights].sort((a, b) => {
    const distA = getDistanceFromCenter(a, canvasSize);
    const distB = getDistanceFromCenter(b, canvasSize);
    return distA - distB;
  });
  return reverse ? sorted.reverse() : sorted;
}

/**
 * Get lights sorted by angle from center
 */
export function getLightsByAngle(
  lights: Light[],
  canvasSize: CanvasSize,
  clockwise: boolean = true
): Light[] {
  const TWO_PI = 2 * Math.PI;
  const START_ANGLE = -Math.PI / 2; // top of the canvas

  // Canvas y grows downward, so increasing atan2 angle is visually clockwise.
  // Both directions start at the top; the light at the top always comes first.
  return lights
    .map(light => {
      const fromTop = (((getAngleFromCenter(light, canvasSize) - START_ANGLE) % TWO_PI) + TWO_PI) % TWO_PI;
      const sweep = clockwise ? fromTop : (TWO_PI - fromTop) % TWO_PI;
      return { light, sweep };
    })
    .sort((a, b) => a.sweep - b.sweep)
    .map(item => item.light);
}

/**
 * Get lights filtered by type
 */
export function filterLightsByType(lights: Light[], types: string[]): Light[] {
  return lights.filter(light => types.includes(light.type));
}

/**
 * Calculate the progress of a spatial effect for a specific light
 * Returns a value from 0 to 1 indicating how far through the effect this light should be
 */
export function calculateSpatialProgress(
  light: Light,
  lights: Light[],
  canvasSize: CanvasSize,
  effectType: string,
  progress: number // Overall effect progress (0 to 1)
): number {
  let lightIndex = -1;
  let totalLights = 0;
  
  switch (effectType) {
    case GlobalEffectType.TopDown:
      const topSorted = getTopLights(lights, canvasSize);
      lightIndex = topSorted.findIndex(l => l.id === light.id);
      totalLights = topSorted.length;
      break;
      
    case GlobalEffectType.MiddleOut:
      const distanceSorted = getLightsByDistance(lights, canvasSize);
      lightIndex = distanceSorted.findIndex(l => l.id === light.id);
      totalLights = distanceSorted.length;
      break;
      
    case GlobalEffectType.WipeLeft:
    case GlobalEffectType.WipeRight:
      const leftSorted = effectType === GlobalEffectType.WipeLeft 
        ? getLeftLights(lights, canvasSize)
        : getRightLights(lights, canvasSize);
      lightIndex = leftSorted.findIndex(l => l.id === light.id);
      totalLights = leftSorted.length;
      break;
      
    case GlobalEffectType.CircleClockwise:
    case GlobalEffectType.CircleCounterClockwise:
      const angleSorted = getLightsByAngle(
        lights,
        canvasSize,
        effectType === GlobalEffectType.CircleClockwise
      );
      lightIndex = angleSorted.findIndex(l => l.id === light.id);
      totalLights = angleSorted.length;
      break;
      
    default:
      return 0;
  }
  
  if (lightIndex === -1) return 0;
  
  // Calculate when this light should activate based on its position in the sequence
  const lightProgress = lightIndex / totalLights;
  
  // Calculate the actual progress for this light
  // If overall progress is 0.5 and this light is at position 0.3, it should be fully active
  // If overall progress is 0.2 and this light is at position 0.3, it should be partially active
  const relativeProgress = Math.max(0, Math.min(1, (progress - lightProgress) / (1 / totalLights)));
  
  return relativeProgress;
}

