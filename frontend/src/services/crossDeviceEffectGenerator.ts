import type { Light, Effect, GlobalEffect } from '../types/models';
import { EffectType, GlobalEffectType, LightType, SegmentPattern } from '../types/models';
import type { CanvasSize } from './spatialCalculator';
import {
  getLeftLights,
  getRightLights,
  getTopLights,
  getLightsByDistance,
  getLightsByAngle,
  filterLightsByType
} from './spatialCalculator';

export interface CrossDeviceEffectConfig {
  startTime: number;
  endTime: number;
  effectType: GlobalEffectType;
  canvasSize: CanvasSize;
  color?: { r: number; g: number; b: number };
  brightness?: number;
  speed?: number;
}

let effectIdCounter = 0;

/** Unique even when many effects are generated within the same millisecond. */
const nextEffectId = (prefix: string, lightId: string): string =>
  `${prefix}_${lightId}_${Date.now()}_${++effectIdCounter}`;

/**
 * Generate cross-device scroll effect that spans multiple strips
 */
export function generateCrossDeviceScroll(
  lights: Light[],
  config: CrossDeviceEffectConfig
): Effect[] {
  const effects: Effect[] = [];
  
  // Get all strips with segments
  const strips = lights.filter(l => 
    (l.type === LightType.GoveeStrip || l.type === LightType.GoveeStripWhite) &&
    l.hasSegments &&
    l.segmentCount
  );
  
  if (strips.length === 0) return effects;
  
  // Sort strips by position based on effect direction
  let sortedStrips: Light[];
  if (config.effectType === GlobalEffectType.WipeLeft || config.effectType === GlobalEffectType.WipeRight) {
    sortedStrips = config.effectType === GlobalEffectType.WipeLeft
      ? getLeftLights(strips, config.canvasSize)
      : getRightLights(strips, config.canvasSize);
  } else if (config.effectType === GlobalEffectType.TopDown) {
    sortedStrips = getTopLights(strips, config.canvasSize);
  } else {
    // Default to left-to-right
    sortedStrips = getLeftLights(strips, config.canvasSize);
  }
  
  // Calculate total segments across all strips
  const totalSegments = sortedStrips.reduce((sum, strip) => sum + (strip.segmentCount || 0), 0);
  const duration = config.endTime - config.startTime;
  const segmentInterval = duration / totalSegments;
  
  // Generate scroll effect for each strip
  let currentSegmentIndex = 0;
  
  for (const strip of sortedStrips) {
    const segmentCount = strip.segmentCount || 0;
    
    // Create a scroll pattern that starts when the scroll "reaches" this strip
    const stripStartTime = config.startTime + (currentSegmentIndex * segmentInterval);
    const stripEndTime = config.startTime + ((currentSegmentIndex + segmentCount) * segmentInterval);
    
    // Ensure we don't exceed the effect end time
    if (stripStartTime < config.endTime) {
      effects.push({
        id: nextEffectId('cross_scroll', strip.id),
        lightId: strip.id,
        startTime: Math.max(config.startTime, stripStartTime),
        endTime: Math.min(config.endTime, stripEndTime),
        type: EffectType.Color,
        parameters: {
          color: config.color || { r: 255, g: 255, b: 255 },
          brightness: config.brightness || 100,
          segmentPattern: SegmentPattern.Scroll,
          segmentSpeed: config.speed || 5,
          segmentColors: config.color 
            ? [config.color, { r: 0, g: 0, b: 0 }] // Scroll with color to black
            : undefined
        }
      });
    }
    
    currentSegmentIndex += segmentCount;
  }
  
  return effects;
}

/**
 * Generate wipe effect across all device types
 */
export function generateCrossDeviceWipe(
  lights: Light[],
  config: CrossDeviceEffectConfig
): Effect[] {
  const effects: Effect[] = [];
  
  // Sort all lights by position
  let sortedLights: Light[];
  if (config.effectType === GlobalEffectType.WipeLeft) {
    sortedLights = getLeftLights(lights, config.canvasSize);
  } else if (config.effectType === GlobalEffectType.WipeRight) {
    sortedLights = getRightLights(lights, config.canvasSize);
  } else {
    sortedLights = getLeftLights(lights, config.canvasSize);
  }
  
  const duration = config.endTime - config.startTime;
  const lightInterval = duration / sortedLights.length;
  
  // Generate effects for each light type
  const bulbs = filterLightsByType(sortedLights, [LightType.LifxBulb, LightType.GoveeBulb]);
  const strips = filterLightsByType(sortedLights, [LightType.GoveeStrip, LightType.GoveeStripWhite]);
  const switches = filterLightsByType(sortedLights, [LightType.GeenioSocket]);
  
  // Process bulbs: fade in sequence
  bulbs.forEach((light, index) => {
    const lightStartTime = config.startTime + (index * lightInterval);
    const fadeDuration = Math.min(0.3, lightInterval * 0.5);
    
    effects.push({
      id: nextEffectId('wipe_bulb', light.id),
      lightId: light.id,
      startTime: lightStartTime,
      endTime: lightStartTime + fadeDuration,
      type: EffectType.Color,
      parameters: {
        color: config.color || { r: 255, g: 255, b: 255 },
        brightness: config.brightness || 100
      }
    });
  });
  
  // Process strips: scroll segments in sequence
  strips.forEach((strip, index) => {
    const stripStartTime = config.startTime + (index * lightInterval);
    
    if (strip.hasSegments && strip.segmentCount) {
      effects.push({
        id: nextEffectId('wipe_strip', strip.id),
        lightId: strip.id,
        startTime: stripStartTime,
        endTime: config.endTime,
        type: EffectType.Color,
        parameters: {
          color: config.color || { r: 255, g: 255, b: 255 },
          brightness: config.brightness || 100,
          segmentPattern: SegmentPattern.Scroll,
          segmentSpeed: config.speed || 5,
          segmentColors: config.color
            ? [config.color, { r: 0, g: 0, b: 0 }]
            : undefined
        }
      });
    } else {
      // Strip without segments: treat like bulb
      effects.push({
        id: nextEffectId('wipe_strip', strip.id),
        lightId: strip.id,
        startTime: stripStartTime,
        endTime: stripStartTime + Math.min(0.3, lightInterval * 0.5),
        type: EffectType.Color,
        parameters: {
          color: config.color || { r: 255, g: 255, b: 255 },
          brightness: config.brightness || 100
        }
      });
    }
  });
  
  // Process switches: toggle in sequence
  switches.forEach((switchLight, index) => {
    const switchStartTime = config.startTime + (index * lightInterval);
    const onDuration = Math.min(0.2, lightInterval * 0.3);
    
    effects.push({
      id: nextEffectId('wipe_switch_on', switchLight.id),
      lightId: switchLight.id,
      startTime: switchStartTime,
      endTime: switchStartTime + onDuration,
      type: EffectType.OnOff,
      parameters: {
        state: true
      }
    });
    
    effects.push({
      id: nextEffectId('wipe_switch_off', switchLight.id),
      lightId: switchLight.id,
      startTime: switchStartTime + onDuration,
      endTime: switchStartTime + onDuration + 0.1,
      type: EffectType.OnOff,
      parameters: {
        state: false
      }
    });
  });
  
  return effects;
}

/**
 * Generate effects for a global spatial effect
 */
export function generateGlobalSpatialEffects(
  lights: Light[],
  globalEffect: GlobalEffect,
  canvasSize: CanvasSize
): Effect[] {
  const effects: Effect[] = [];
  
  // Filter lights if needed
  let targetLights = lights;
  if (!globalEffect.affectsAllLights && globalEffect.lightTypeFilter) {
    targetLights = filterLightsByType(lights, globalEffect.lightTypeFilter.map(t => t.toString()));
  }
  
  const config: CrossDeviceEffectConfig = {
    startTime: globalEffect.startTime,
    endTime: globalEffect.endTime,
    effectType: globalEffect.globalEffectType,
    canvasSize,
    color: globalEffect.spatialParameters.color,
    brightness: globalEffect.spatialParameters.brightness,
    speed: globalEffect.spatialParameters.speed || 5
  };
  
  // Generate effects based on type
  switch (globalEffect.globalEffectType) {
    case GlobalEffectType.WipeLeft:
    case GlobalEffectType.WipeRight:
      // Check if we have strips for cross-device scroll
      const hasStrips = targetLights.some(l => 
        (l.type === LightType.GoveeStrip || l.type === LightType.GoveeStripWhite) &&
        l.hasSegments
      );
      
      if (hasStrips) {
        // Generate cross-device scroll for strips
        const stripEffects = generateCrossDeviceScroll(targetLights, config);
        effects.push(...stripEffects);
        
        // Generate wipe for other device types
        const nonStrips = targetLights.filter(l => 
          !((l.type === LightType.GoveeStrip || l.type === LightType.GoveeStripWhite) && l.hasSegments)
        );
        if (nonStrips.length > 0) {
          const wipeConfig = { ...config };
          const wipeEffects = generateCrossDeviceWipe(nonStrips, wipeConfig);
          effects.push(...wipeEffects);
        }
      } else {
        // No strips, just generate wipe for all
        const wipeEffects = generateCrossDeviceWipe(targetLights, config);
        effects.push(...wipeEffects);
      }
      break;
      
    case GlobalEffectType.TopDown:
      // Top-down: Turn lights OFF from top to bottom (fade out)
      const topDownDuration = globalEffect.endTime - globalEffect.startTime;
      const topDownSortedLights = getTopLights(targetLights, canvasSize);
      const topDownLightInterval = topDownDuration / topDownSortedLights.length;
      
      topDownSortedLights.forEach((light, index) => {
        const lightStartTime = globalEffect.startTime + (index * topDownLightInterval);
        const fadeDuration = globalEffect.spatialParameters.fadeType === 'instant' 
          ? 0 
          : Math.min(0.3, topDownLightInterval * 0.5);

        // Light everything at the start so the top-to-bottom fade-off is visible
        // (matches the preview in EffectMapper.vue).
        if (index > 0) {
          effects.push(light.type === LightType.GeenioSocket
            ? {
                id: nextEffectId('global_switch_on', light.id),
                lightId: light.id,
                startTime: globalEffect.startTime,
                endTime: lightStartTime,
                type: EffectType.OnOff,
                parameters: { state: true }
              }
            : {
                id: nextEffectId('global_bulb_on', light.id),
                lightId: light.id,
                startTime: globalEffect.startTime,
                endTime: lightStartTime,
                type: EffectType.Color,
                parameters: {
                  color: globalEffect.spatialParameters.color || { r: 255, g: 255, b: 255 },
                  brightness: globalEffect.spatialParameters.brightness || 100
                }
              });
        }
        
        if (light.type === LightType.GeenioSocket) {
          // Switches: turn off (no transition)
          effects.push({
            id: nextEffectId('global_switch', light.id),
            lightId: light.id,
            startTime: lightStartTime,
            endTime: lightStartTime + 0.2,
            type: EffectType.OnOff,
            parameters: {
              state: false // Turn OFF
            }
          });
        } else {
          // Bulbs and strips: turn off with fade
          effects.push({
            id: nextEffectId('global_bulb', light.id),
            lightId: light.id,
            startTime: lightStartTime,
            endTime: lightStartTime + fadeDuration,
            type: EffectType.OnOff,
            parameters: {
              state: false, // Turn OFF
              transition: fadeDuration
            }
          });
        }
      });
      break;
      
    case GlobalEffectType.MiddleOut:
    case GlobalEffectType.CircleClockwise:
    case GlobalEffectType.CircleCounterClockwise:
      // Generate sequential effects based on spatial order
      const duration = globalEffect.endTime - globalEffect.startTime;
      let sortedLights: Light[];
      
      if (globalEffect.globalEffectType === GlobalEffectType.MiddleOut) {
        sortedLights = getLightsByDistance(targetLights, canvasSize);
      } else {
        sortedLights = getLightsByAngle(
          targetLights,
          canvasSize,
          globalEffect.globalEffectType === GlobalEffectType.CircleClockwise
        );
      }
      
      const lightInterval = duration / sortedLights.length;
      
      sortedLights.forEach((light, index) => {
        const lightStartTime = globalEffect.startTime + (index * lightInterval);
        const fadeDuration = globalEffect.spatialParameters.fadeType === 'instant' 
          ? 0 
          : Math.min(0.3, lightInterval * 0.5);
        
        if (light.type === LightType.GeenioSocket) {
          // Switches: toggle (no transition)
          effects.push({
            id: nextEffectId('global_switch', light.id),
            lightId: light.id,
            startTime: lightStartTime,
            endTime: lightStartTime + 0.2,
            type: EffectType.OnOff,
            parameters: {
              state: true
            }
          });
        } else if ((light.type === LightType.GoveeStrip || light.type === LightType.GoveeStripWhite) && 
                   light.hasSegments && light.segmentCount) {
          // Strips with segments: use scroll pattern
          effects.push({
            id: nextEffectId('global_strip', light.id),
            lightId: light.id,
            startTime: lightStartTime,
            endTime: globalEffect.endTime,
            type: EffectType.Color,
            parameters: {
              color: globalEffect.spatialParameters.color || { r: 255, g: 255, b: 255 },
              brightness: globalEffect.spatialParameters.brightness || 100,
              segmentPattern: SegmentPattern.Scroll,
              segmentSpeed: globalEffect.spatialParameters.speed || 5,
              segmentColors: globalEffect.spatialParameters.color
                ? [globalEffect.spatialParameters.color, { r: 0, g: 0, b: 0 }]
                : undefined
            }
          });
        } else {
          // Bulbs and strips without segments: fade
          effects.push({
            id: nextEffectId('global_bulb', light.id),
            lightId: light.id,
            startTime: lightStartTime,
            endTime: lightStartTime + fadeDuration,
            type: EffectType.Color,
            parameters: {
              color: globalEffect.spatialParameters.color || { r: 255, g: 255, b: 255 },
              brightness: globalEffect.spatialParameters.brightness || 100
            }
          });
        }
      });
      break;
  }
  
  return effects;
}

