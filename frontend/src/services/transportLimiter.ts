import type { Effect, Light } from '../types/models';
import { EffectType, TRANSPORT_MIN_CUE_SPACING, getTransportType, isGoveeType } from '../types/models';
import { hasSceneEntity, isSceneCueParameters } from './stripScenes';

const EPSILON = 1e-6;
const SELECT_ENTITY_PATTERN = /^select\.[a-z0-9_]+$/;
const isSelectEntityId = (value: string | undefined): value is string =>
  typeof value === 'string' && SELECT_ENTITY_PATTERN.test(value);

/**
 * Stricter published Govee cloud limit (calls per minute per device, see `.agents/skills/external-service-limits/limits.md`).
 * Used as the single source of truth across planners, budget enforcement, and call warnings.
 */
export const CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE = 10;
/** The sliding window the per-minute cloud limit is counted over (seconds). */
export const CLOUD_WINDOW_SECONDS = 60;
/** A plug (relay) toggles at most once per this many seconds. */
export const LOCKED_PLUG_MIN_SECONDS = 6;
/** Scene cues on one strip are at least this far apart (cloud call on sceneEntityId). */
export const SCENE_MIN_GAP_SECONDS = 7;

/**
 * Sliding-window count shared by the choreographer's cloud cap, budget enforcement, and the call estimate:
 * starting at each call, how many calls (that one included) fall in `[t, t + windowSeconds)`. `sortedTimes` must be ascending.
 */
export function callsInWindowFrom(sortedTimes: readonly number[], index: number, windowSeconds = CLOUD_WINDOW_SECONDS): number {
  let count = 0;
  for (let j = index; j < sortedTimes.length && sortedTimes[j] < sortedTimes[index] + windowSeconds - EPSILON; j++) count++;
  return count;
}

/** The most calls any sliding window holds (0 for no calls). */
export function maxCallsInWindow(times: readonly number[], windowSeconds = CLOUD_WINDOW_SECONDS): number {
  const sorted = [...times].sort((a, b) => a - b);
  let most = 0;
  for (let i = 0; i < sorted.length; i++) most = Math.max(most, callsInWindowFrom(sorted, i, windowSeconds));
  return most;
}

/**
 * A strip with a scene entity sends its scene cues through the Govee cloud (wez), so those cues get the cloud spacing
 * even though the strip's solid colour cues stay on the local entity. A scene cue closer than the cloud spacing to the
 * strip's previous scene cue is dropped (the choreographer never makes one; this guards edited and imported shows).
 */
function enforceSceneEntitySpacing(effects: Effect[], lights: Light[]): Effect[] {
  const sceneLights = new Set(lights.filter(hasSceneEntity).map(l => l.id));
  if (sceneLights.size === 0) return effects;
  const spacing = TRANSPORT_MIN_CUE_SPACING.cloud_iot;
  const lastScene = new Map<string, number>();
  const dropped = new Set<Effect>();
  for (const effect of [...effects].sort((a, b) => a.startTime - b.startTime)) {
    if (!sceneLights.has(effect.lightId) || !isSceneCueParameters(effect.parameters)) continue;
    const previous = lastScene.get(effect.lightId);
    if (previous !== undefined && effect.startTime - previous < spacing - EPSILON) dropped.add(effect);
    else lastScene.set(effect.lightId, effect.startTime);
  }
  return dropped.size === 0 ? effects : effects.filter(effect => !dropped.has(effect));
}

/**
 * Enforce per-light minimum cue spacing for rate-limited transports
 * (cloud_iot >= 2.0 s, relay_switch >= 0.5 s). A cue that arrives too soon is deferred
 * to the earliest allowed time; when several cues collide only the latest one is kept
 * (it carries the most recent intended state) and it is dropped entirely if deferring it
 * would crowd the next on-time cue. Local LAN lights are untouched.
 */
export function enforceTransportSpacing(allEffects: Effect[], lights: Light[]): Effect[] {
  const effects = enforceSceneEntitySpacing(allEffects, lights);
  const lightsById = new Map(lights.map(l => [l.id, l]));
  const byLight = new Map<string, Effect[]>();
  for (const effect of effects) {
    const list = byLight.get(effect.lightId);
    if (list) list.push(effect);
    else byLight.set(effect.lightId, [effect]);
  }

  const result: Effect[] = [];
  for (const [lightId, list] of byLight) {
    const light = lightsById.get(lightId);
    const spacing = light ? TRANSPORT_MIN_CUE_SPACING[getTransportType(light)] : 0;
    if (!spacing) {
      result.push(...list);
      continue;
    }

    const sorted = [...list].sort((a, b) => a.startTime - b.startTime);
    const kept: Effect[] = [];
    let pending: Effect | null = null;

    const placePending = (deadline: number) => {
      if (!pending) return;
      const last = kept[kept.length - 1];
      const start = last.startTime + spacing;
      if (start + spacing <= deadline + EPSILON) {
        kept.push({ ...pending, startTime: start, endTime: Math.max(start, pending.endTime) });
      } else {
        // Superseded by the next on-time cue; hold the previous state until then
        last.endTime = Math.max(last.endTime, pending.endTime);
      }
      pending = null;
    };

    for (const effect of sorted) {
      const last = kept[kept.length - 1];
      if (!last || effect.startTime - last.startTime >= spacing - EPSILON) {
        placePending(effect.startTime);
        kept.push({ ...effect });
      } else {
        pending = effect;
      }
    }

    if (pending && kept.length > 0) {
      const last = kept[kept.length - 1];
      const start = last.startTime + spacing;
      kept.push({ ...pending, startTime: start, endTime: Math.max(start, pending.endTime) });
    }

    for (let i = 0; i < kept.length - 1; i++) {
      kept[i].endTime = Math.min(kept[i].endTime, kept[i + 1].startTime);
    }

    result.push(...kept);
  }

  return result.sort((a, b) => a.startTime - b.startTime);
}

const isCloudMusicModeCue = (effect: Pick<Effect, 'parameters'>, light: Light): boolean =>
  !!light.musicModeEntityId && !!effect.parameters.goveeMusicMode;

const isCloudStripSceneCue = (effect: Pick<Effect, 'parameters'>, light: Light): boolean =>
  hasSceneEntity(light) && isSceneCueParameters(effect.parameters);

/** A cloud_iot Govee bulb cue with a valid select musicModeEntityId emits 2 cloud calls (turn_on + select_option), matching YamlGenerator. */
const isTwoCallCloudCue = (effect: Pick<Effect, 'parameters'>, light: Light): boolean =>
  !!effect.parameters.goveeMusicMode && isGoveeType(light.type) && isSelectEntityId(light.musicModeEntityId);

/** Effective show end time matching `YamlGenerator.showEndTime(lastCueEnd, duration)`. */
export function effectiveCloudEndTime(effects: readonly Pick<Effect, 'endTime'>[], duration: number): number {
  const lastCueEnd = effects.reduce((m, e) => Math.max(m, e.endTime), 0);
  if (duration > 0) return lastCueEnd > 0 ? Math.min(lastCueEnd, duration) : duration;
  return lastCueEnd;
}

/**
 * Enforce the relay switch budget (`>= LOCKED_PLUG_MIN_SECONDS` (6 s) spacing and `<= floor(dur / 6)` cues per plug).
 * No-op when a plug already obeys both constraints. When thinning is needed, redundant identical consecutive OnOff
 * states are skipped so a plug never gets stuck ON for the whole song.
 */
export function enforceRelayBudget<T extends Omit<Effect, 'id'>>(
  out: T[],
  lights: readonly Light[],
  duration: number,
  options: { onlyWhenOverBudget?: boolean } = {}
): T[] {
  const dur = Math.max(1, duration);
  const lightsById = new Map(lights.map(l => [l.id, l]));
  const maxRelayCuesPerPlug = Math.floor(dur / LOCKED_PLUG_MIN_SECONDS);

  for (const light of lights) {
    const l = lightsById.get(light.id);
    if (!l || getTransportType(l) !== 'relay_switch') continue;
    const mine = out.filter(e => e.lightId === light.id).sort((a, b) => a.startTime - b.startTime);
    if (mine.length === 0) continue;

    // Fast path: already within spacing and per-song cap -> leave untouched (preserves existing locked show hashes).
    let needsThinning = mine.length > maxRelayCuesPerPlug;
    if (!needsThinning && !options.onlyWhenOverBudget) {
      for (let i = 1; i < mine.length; i++) {
        if (mine[i].startTime - mine[i - 1].startTime < LOCKED_PLUG_MIN_SECONDS - EPSILON) {
          needsThinning = true;
          break;
        }
      }
    }
    if (!needsThinning) continue;

    const kept: T[] = [];
    for (const cue of mine) {
      const prev = kept[kept.length - 1];
      const sameOnOffState =
        !!prev &&
        prev.type === EffectType.OnOff &&
        cue.type === EffectType.OnOff &&
        cue.parameters.state === prev.parameters.state;
      const gapOk = !prev || cue.startTime - prev.startTime >= LOCKED_PLUG_MIN_SECONDS - EPSILON;
      if (!sameOnOffState && gapOk && kept.length < maxRelayCuesPerPlug) {
        kept.push(cue);
      } else {
        if (prev) prev.endTime = Math.max(prev.endTime, cue.endTime);
        const idx = out.indexOf(cue);
        if (idx >= 0) out.splice(idx, 1);
      }
    }
  }
  return out;
}

/**
 * Enforce per-transport song budgets across ALL generation paths (locked, non-locked, native, and legacy):
 * 1. Cloud lights (`cloud_iot`): sliding 60 s cap of `CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE` (10) calls per physical
 *    device, counting start turn-off (when first cue >= cloud spacing), end turn-off at `effectiveCloudEndTime`, and
 *    2 calls for a Govee cloud bulb cue carrying `goveeMusicMode` with a `select.*` `musicModeEntityId`.
 * 2. Cloud strip entities (`sceneEntityId` and `musicModeEntityId` pooled into ONE per-device group):
 *    `SCENE_MIN_GAP_SECONDS` (7 s) minimum gap and sliding 60 s cap of 10 calls per physical device. Excess cloud cues
 *    downgrade to local solid colour cues so the strip remains lit on its local LAN entity.
 * 3. Relay switches (`relay_switch`): `enforceRelayBudget` (`>= 6 s` spacing, `<= floor(dur / 6)` cues, preferring
 *    state changes when thinning). Local LAN lights are untouched.
 */
export function enforceTransportBudgets<T extends Omit<Effect, 'id'>>(
  allEffects: T[],
  lights: readonly Light[],
  duration: number
): T[] {
  const dur = Math.max(1, duration);
  const out = allEffects.map(e => ({ ...e, parameters: { ...e.parameters } }));

  // 1. Cloud-only lights (`cloud_iot`): >= 2.0 s spacing + <= 10 calls in any sliding 60 s window (incl. start/end turn-offs)
  for (const light of lights) {
    if (getTransportType(light) !== 'cloud_iot') continue;
    const mine = out.filter(e => e.lightId === light.id).sort((a, b) => a.startTime - b.startTime);
    if (mine.length === 0) continue;

    // First drop any cues closer than the cloud spacing
    const spaced: T[] = [];
    for (const cue of mine) {
      const prev = spaced[spaced.length - 1];
      if (!prev || cue.startTime - prev.startTime >= TRANSPORT_MIN_CUE_SPACING.cloud_iot - EPSILON) {
        spaced.push(cue);
      } else {
        prev.endTime = Math.max(prev.endTime, cue.endTime);
        const idx = out.indexOf(cue);
        if (idx >= 0) out.splice(idx, 1);
      }
    }

    const buildEvents = (list: T[]): number[] => {
      const times: number[] = [];
      for (const cue of list) {
        times.push(cue.startTime);
        if (isTwoCallCloudCue(cue, light)) times.push(cue.startTime);
      }
      if (list.length === 0 || list[0].startTime >= TRANSPORT_MIN_CUE_SPACING.cloud_iot) times.unshift(0);
      times.push(effectiveCloudEndTime(out, dur));
      return times.sort((a, b) => a - b);
    };

    while (spaced.length > 0) {
      const events = buildEvents(spaced);
      let overStart: number | null = null;
      for (let i = 0; i < events.length; i++) {
        if (callsInWindowFrom(events, i, CLOUD_WINDOW_SECONDS) > CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE) {
          overStart = events[i];
          break;
        }
      }
      if (overStart === null) break;
      const windowEnd = overStart + CLOUD_WINDOW_SECONDS - EPSILON;
      // Drop the latest cue inside the offending window (prefer keeping section openings / earliest cues)
      let victimIdx = -1;
      for (let k = spaced.length - 1; k >= 0; k--) {
        if (spaced[k].startTime >= overStart - EPSILON && spaced[k].startTime < windowEnd) {
          victimIdx = k;
          break;
        }
      }
      if (victimIdx < 0) break;
      const [removed] = spaced.splice(victimIdx, 1);
      if (victimIdx > 0) {
        spaced[victimIdx - 1].endTime = Math.max(spaced[victimIdx - 1].endTime, removed.endTime);
      }
      const outIdx = out.indexOf(removed);
      if (outIdx >= 0) out.splice(outIdx, 1);
    }
  }

  // 2. Cloud strip scene + music-mode entities pooled per physical device: downgrade excess cloud cues to local colour
  const downgradeToLocalColor = (cue: T) => {
    const p = { ...cue.parameters };
    delete p.nativeEffectName;
    delete p.goveeMusicMode;
    if (!p.color) p.color = { r: 255, g: 255, b: 255 };
    if (p.brightness === undefined) p.brightness = 80;
    cue.type = EffectType.Color;
    cue.parameters = p;
  };

  for (const light of lights) {
    if (getTransportType(light) === 'cloud_iot') continue;
    if (!hasSceneEntity(light) && !light.musicModeEntityId) continue;
    const cues = out
      .filter(e => e.lightId === light.id && (isCloudStripSceneCue(e, light) || isCloudMusicModeCue(e, light)))
      .sort((a, b) => a.startTime - b.startTime);
    if (cues.length === 0) continue;

    const kept: T[] = [];
    for (const cue of cues) {
      const prev = kept[kept.length - 1];
      if (!prev || cue.startTime - prev.startTime >= SCENE_MIN_GAP_SECONDS - EPSILON) {
        kept.push(cue);
      } else {
        downgradeToLocalColor(cue);
      }
    }
    while (kept.length > 0) {
      const times = kept.map(e => e.startTime);
      let overStart: number | null = null;
      for (let i = 0; i < times.length; i++) {
        if (callsInWindowFrom(times, i, CLOUD_WINDOW_SECONDS) > CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE) {
          overStart = times[i];
          break;
        }
      }
      if (overStart === null) break;
      const windowEnd = overStart + CLOUD_WINDOW_SECONDS - EPSILON;
      let victimIdx = -1;
      for (let k = kept.length - 1; k >= 0; k--) {
        if (kept[k].startTime >= overStart - EPSILON && kept[k].startTime < windowEnd) {
          victimIdx = k;
          break;
        }
      }
      if (victimIdx < 0) break;
      const [removed] = kept.splice(victimIdx, 1);
      downgradeToLocalColor(removed);
    }
  }

  // 3. Relay switches (`relay_switch`): >= LOCKED_PLUG_MIN_SECONDS (6 s) spacing and <= floor(dur / 6) cues per plug
  enforceRelayBudget(out, lights, dur);

  return out.sort((a, b) => a.startTime - b.startTime);
}
