/**
 * Palette-locked strip motion — decorate segmented strip cues with Scroll / Wave / PianoKeys
 * so streetside + 3D preview show on-strip motion while colours stay in the theme palette.
 *
 * Runs after Pulse Lock so flash timing stays plain whole-strip; resting cues get the motion.
 * Cue count is unchanged (parameters only) so the shared pulse/LAN budget is not inflated.
 */
import type { Effect, Light } from '../types/models';
import { EffectType, LightType, SegmentPattern } from '../types/models';
import type { EnergyTier } from './songPlan';

export type RGB = { r: number; g: number; b: number };

export interface StripMotionSection {
  startTime: number;
  endTime: number;
  energyTier: EnergyTier;
}

export interface StripMotionInput {
  effects: readonly Effect[];
  lights: readonly Light[];
  sections: readonly StripMotionSection[];
  palette: readonly RGB[];
}

export interface StripMotionReport {
  decorated: number;
  byTier: Record<EnergyTier, number>;
}

const WHITE: RGB = { r: 255, g: 255, b: 255 };

const sameRgb = (a: RGB, b: RGB): boolean => a.r === b.r && a.g === b.g && a.b === b.b;

const isWhiteish = (c: RGB): boolean => c.r >= 245 && c.g >= 245 && c.b >= 230;

/** Second colour for the pattern: other palette hue, else white. */
export function pickStripMotionAccent(primary: RGB, palette: readonly RGB[]): RGB {
  const other = palette.find(c => !sameRgb(c, primary) && !isWhiteish(c));
  if (other) return { ...other };
  const white = palette.find(c => isWhiteish(c));
  if (white && !sameRgb(white, primary)) return { ...white };
  if (!isWhiteish(primary)) return { ...WHITE };
  // Primary is white: fall back to first non-white palette colour, else dim.
  const coloured = palette.find(c => !isWhiteish(c));
  return coloured ? { ...coloured } : { r: 40, g: 40, b: 40 };
}

/**
 * Tier → segment pattern. Peak uses a fast Wave (piano-style chase in the 3D preview) rather than
 * `PianoKeys`, which expands to many HA service calls per cue and can blow the shared pulse ceiling.
 * Budgeted PianoKeys export is a follow-up once HA segment control is real.
 */
export function stripMotionForTier(tier: EnergyTier): { pattern: SegmentPattern; speed: number } {
  if (tier === 'calm') return { pattern: SegmentPattern.Scroll, speed: 2 };
  if (tier === 'groove') return { pattern: SegmentPattern.Wave, speed: 5 };
  return { pattern: SegmentPattern.Wave, speed: 8 };
}

const isSegmentedColorStrip = (light: Light): boolean =>
  light.type === LightType.GoveeStrip && !!light.hasSegments && (light.segmentCount ?? 0) > 1;

const tierAt = (sections: readonly StripMotionSection[], time: number): EnergyTier => {
  for (const section of sections) {
    if (time >= section.startTime - 1e-6 && time < section.endTime - 1e-6) return section.energyTier;
  }
  return sections.length > 0 ? sections[sections.length - 1].energyTier : 'groove';
};

/**
 * Decorate palette-locked strip cues with tiered segment motion. Idempotent for cues that already
 * carry a segment pattern or a device scene/music mode.
 */
export function applyLockedStripMotion(input: StripMotionInput): { effects: Effect[]; report: StripMotionReport } {
  const report: StripMotionReport = {
    decorated: 0,
    byTier: { calm: 0, groove: 0, peak: 0 }
  };
  const stripIds = new Set(input.lights.filter(isSegmentedColorStrip).map(l => l.id));
  if (stripIds.size === 0 || input.sections.length === 0) {
    return { effects: [...input.effects], report };
  }

  const effects = input.effects.map(effect => {
    if (!stripIds.has(effect.lightId) || effect.type !== EffectType.Color) return effect;
    const p = effect.parameters;
    if (!p.color) return effect;
    if (p.nativeEffectName || p.goveeMusicMode || p.lifxEffect) return effect;
    if (p.segmentPattern && p.segmentPattern !== SegmentPattern.None) return effect;
    // Pulse flashes stay solid whole-strip so the hit reads; dark rests stay dark.
    if (p.pulseFlash) return effect;
    if ((p.brightness ?? 100) < 15) return effect;

    const tier = tierAt(input.sections, effect.startTime);
    const { pattern, speed } = stripMotionForTier(tier);
    const accent = pickStripMotionAccent(p.color, input.palette);

    report.decorated++;
    report.byTier[tier]++;

    return {
      ...effect,
      parameters: {
        ...p,
        segmentPattern: pattern,
        segmentSpeed: speed,
        segmentColors: [{ ...p.color }, accent]
      }
    };
  });

  return { effects, report };
}
