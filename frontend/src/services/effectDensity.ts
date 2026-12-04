import type { Effect, Light } from '../types/models';
import { getTransportType } from '../types/models';

/** How often a light may change look. Each change becomes Home Assistant service calls in the script. */
export type EffectDensity = 'sparse' | 'normal' | 'dense';

/** Minimum seconds a LAN light holds one cue (cloud and relay lights already have their own spacing). */
export const EFFECT_DENSITY_MIN_HOLD: Record<EffectDensity, number> = {
  sparse: 1.0,
  normal: 0.5,
  dense: 0.25
};

export const EFFECT_DENSITY_LABELS: Record<EffectDensity, string> = {
  sparse: 'Sparse (about 1 change per second per light)',
  normal: 'Normal (about 2 changes per second per light)',
  dense: 'Dense (about 4 changes per second per light)'
};

const EPSILON = 1e-6;
const CONTIGUOUS = 0.05;

/** Cues that carry a Govee music mode, a firmware scene or a LIFX effect. Thinning must keep every one. */
const isHardwareEffectCue = (effect: Effect): boolean => {
  const p = effect.parameters;
  return !!(p.goveeMusicMode || p.nativeEffectName || p.lifxEffect);
};

/**
 * Thin out the per-frame cues the generator emits for local LAN lights: a cue arriving before
 * `minHold` seconds have passed since the last kept cue is dropped, and the kept cue is held through the
 * dropped one so the light does not go dark in between. Gaps (a light that was off) stay gaps.
 * Cloud and relay lights are untouched; `enforceTransportSpacing` already limits them.
 */
export function thinLocalEffects(effects: Effect[], lights: Light[], minHold: number): Effect[] {
  if (minHold <= 0) return effects;
  const lanLights = new Set(lights.filter(l => getTransportType(l) === 'local_lan').map(l => l.id));
  const byLight = new Map<string, Effect[]>();
  const passthrough: Effect[] = [];

  for (const effect of effects) {
    if (!lanLights.has(effect.lightId)) {
      passthrough.push(effect);
      continue;
    }
    const list = byLight.get(effect.lightId);
    if (list) list.push(effect);
    else byLight.set(effect.lightId, [effect]);
  }

  const result = passthrough;
  for (const list of byLight.values()) {
    const sorted = [...list].sort((a, b) => a.startTime - b.startTime);
    let last: Effect | null = null;
    for (const effect of sorted) {
      if (!last || effect.startTime - last.startTime >= minHold - EPSILON) {
        last = { ...effect };
        result.push(last);
      } else if (isHardwareEffectCue(effect)) {
        // A music mode, firmware scene or LIFX effect is a single command for a whole section: never drop it.
        // The previous kept cue ends where it starts instead of being stretched over it.
        if (last.endTime > effect.startTime) last.endTime = effect.startTime;
        if (last.endTime - last.startTime < EPSILON && !isHardwareEffectCue(last)) result.splice(result.indexOf(last), 1);
        last = { ...effect };
        result.push(last);
      } else if (effect.startTime <= last.endTime + CONTIGUOUS) {
        last.endTime = Math.max(last.endTime, effect.endTime);
      }
    }
  }
  return result.sort((a, b) => a.startTime - b.startTime);
}
