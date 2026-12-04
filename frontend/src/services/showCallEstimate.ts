import type { Effect, ExportConfig, GlobalEffect, Light } from '../types/models';
import { getLatencyClass, getLightIntegration, getTransportType } from '../types/models';
import {
  CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE,
  CLOUD_WINDOW_SECONDS,
  LOCKED_PLUG_MIN_SECONDS,
  PULSE_HIGH_CEILING_MULTIPLIER,
  lockedCueBudget,
  maxCallsInWindow,
  type LockedDensity
} from './sceneChoreographer';
import { YamlGenerator, type TwoLaneScripts } from './yamlGenerator';
import { showLights } from './lightsInShow';

/** Legacy total-call warning threshold for non-locked themes (e.g. Dynamic, Beat Blink, Scene Choreography). */
export const CALL_ESTIMATE_WARNING_THRESHOLD = 300;

const ESTIMATE_CONFIG: ExportConfig = { mqttTopic: 'estimate', scriptName: 'estimate', transitionSpeed: 0.3 };

/** Number of `- service:` entries in a generated script, the same count the exporter shows. */
export const countServiceCalls = (scriptYaml: string): number => (scriptYaml.match(/- service:/g) || []).length;

/**
 * The exact number of Home Assistant service calls in the single script the designer deploys: it generates that
 * script (yamlGenerator.generateScriptOnly, the path YamlExporter uses) and counts its `- service:` entries. That
 * includes the start-of-show and end-of-show turn-offs and any effect-stop housekeeping the export adds.
 * A private generator is used so the shared exporter's warnings are left alone.
 *
 * `groupCalls` must match the export: with it on, simultaneous identical `local_lan` calls within the same
 * integration (`govee_lan` strips with strips, `lifx` lamps with lamps — never mixed) are one `- service:` entry
 * with an `entity_id` list, so a group counts as one call. It is off by default, like the exporter.
 */
export function estimateServiceCalls(
  effects: Effect[],
  lights: Light[],
  duration: number,
  globalEffects?: GlobalEffect[],
  canvasSize?: { width: number; height: number },
  groupCalls = false
): number {
  const config = groupCalls ? { ...ESTIMATE_CONFIG, groupCalls } : ESTIMATE_CONFIG;
  const script = new YamlGenerator().generateScriptOnly(lights, effects, config, duration, globalEffects, canvasSize);
  return countServiceCalls(script);
}

/** Service calls of the `two-lane` export, per script and in total (`total` is what the exported YAML contains). */
export interface LaneCallEstimate {
  fast: number;
  slow: number;
  /** The coordinator's two `script.turn_on` calls. */
  coordinator: number;
  total: number;
}

/** Counts the `- service:` entries of the three scripts of a two-lane export (the exporter shows the same numbers). */
export function countLaneCalls(scripts: Pick<TwoLaneScripts, 'fastScript' | 'slowScript' | 'coordinatorScript'>): LaneCallEstimate {
  const fast = countServiceCalls(scripts.fastScript);
  const slow = countServiceCalls(scripts.slowScript);
  const coordinator = countServiceCalls(scripts.coordinatorScript);
  return { fast, slow, coordinator, total: fast + slow + coordinator };
}

/**
 * The exact calls of the `two-lane` export: it generates the three scripts (`generateTwoLaneScripts`, the path
 * YamlExporter uses) and counts their `- service:` entries. Two-lane scripts are always call-grouped. The start and
 * end turn-offs of each light are counted in that light's lane. Groups never mix integrations, so the lane split
 * cuts no group and the total is the grouped single script's count plus the two coordinator calls.
 */
export function estimateLaneCalls(
  effects: Effect[],
  lights: Light[],
  duration: number,
  globalEffects?: GlobalEffect[],
  canvasSize?: { width: number; height: number }
): LaneCallEstimate {
  const scripts = new YamlGenerator().generateTwoLaneScripts(lights, effects, ESTIMATE_CONFIG, duration, globalEffects, canvasSize);
  return countLaneCalls(scripts);
}

/** Per-transport breakdown of Home Assistant service calls in an exported script (or two-lane scripts). */
export interface TransportCallBreakdown {
  localFast: number;
  localSlow: number;
  cloud: number;
  relay: number;
  coordinator: number;
  total: number;
  /** Per-entity call counts for cloud calls, used to enforce the per-device cloud rate limit instead of pooling. */
  cloudByEntity?: Record<string, number>;
  /**
   * When each cloud entity's calls happen (seconds from the start of the script, ascending), read from the generated
   * script's waits. The per-minute cloud limit is checked over sliding 60 s windows of these, never as a song average.
   * Absent on a hand-built breakdown, which falls back to the per-song average.
   */
  cloudTimesByEntity?: Record<string, number[]>;
}

type TransportBucket = 'localFast' | 'localSlow' | 'cloud' | 'relay' | 'coordinator';

const buildEntityBucketMap = (lights: readonly Light[]): Map<string, TransportBucket> => {
  const map = new Map<string, TransportBucket>();
  for (const light of lights) {
    const transport = getTransportType(light);
    const integration = getLightIntegration(light);
    const bucket: TransportBucket =
      transport === 'cloud_iot'
        ? 'cloud'
        : integration === 'relay'
          ? 'relay'
          : getLatencyClass(light) === 'fast'
            ? 'localFast'
            : 'localSlow';
    if (light.entityId) map.set(light.entityId, bucket);
    // Strip scene entities and music-mode selects go through the Govee cloud (wez/govee2mqtt).
    if (light.sceneEntityId) map.set(light.sceneEntityId, 'cloud');
    if (light.musicModeEntityId) map.set(light.musicModeEntityId, 'cloud');
  }
  return map;
};

const classifyEntity = (entityId: string, service: string, map: ReadonlyMap<string, TransportBucket>): TransportBucket => {
  if (service === 'script.turn_on' || entityId.startsWith('script.')) return 'coordinator';
  const known = map.get(entityId);
  if (known) return known;
  if (entityId.startsWith('switch.')) return 'relay';
  if (entityId.startsWith('select.')) return 'cloud';
  return 'localSlow';
};

/**
 * Count `- service:` calls in a generated script YAML split by transport (`localFast`, `localSlow`, `cloud`, `relay`,
 * `coordinator`). Because call grouping never mixes integrations, every entity in a grouped call belongs to the same
 * bucket, so reading the first `entity_id` classifies the call exactly.
 */
export function countCallsByTransport(scriptYaml: string, lights: readonly Light[]): TransportCallBreakdown {
  const map = buildEntityBucketMap(lights);
  const cloudByEntity: Record<string, number> = {};
  const cloudTimesByEntity: Record<string, number[]> = {};
  const counts: TransportCallBreakdown = { localFast: 0, localSlow: 0, cloud: 0, relay: 0, coordinator: 0, total: 0, cloudByEntity, cloudTimesByEntity };
  let currentService: string | null = null;
  let classified = false;
  let expectingList = false;
  // The script waits until an absolute time before a step (`waitUntil`); a call happens at the latest such time.
  let now = 0;
  let callTime = 0;
  const countCloud = (entityId: string) => {
    cloudByEntity[entityId] = (cloudByEntity[entityId] ?? 0) + 1;
    (cloudTimesByEntity[entityId] ??= []).push(callTime);
  };

  const flushFallback = () => {
    if (currentService && !classified) {
      const bucket: TransportBucket = currentService === 'script.turn_on' ? 'coordinator' : 'localSlow';
      counts[bucket]++;
      counts.total++;
      classified = true;
    }
  };

  for (const rawLine of scriptYaml.split('\n')) {
    const waitMatch = /seconds:\s*"\{\{\s*\[0,\s*\(\s*([0-9]+(?:\.[0-9]+)?)\s*-\s*\(as_timestamp/.exec(rawLine);
    if (waitMatch) now = Number(waitMatch[1]);
    const serviceMatch = /^\s*- service:\s*(\S+)/.exec(rawLine);
    if (serviceMatch) {
      flushFallback();
      currentService = serviceMatch[1];
      callTime = now;
      classified = false;
      expectingList = false;
      continue;
    }
    if (!currentService || classified) continue;
    const singleEntity = /^\s*entity_id:\s*(\S+)/.exec(rawLine);
    if (singleEntity) {
      const entityId = singleEntity[1].replace(/^['"]|['"]$/g, '');
      const bucket = classifyEntity(entityId, currentService, map);
      counts[bucket]++;
      counts.total++;
      if (bucket === 'cloud') countCloud(entityId);
      classified = true;
      continue;
    }
    if (/^\s*entity_id:\s*$/.test(rawLine)) {
      expectingList = true;
      continue;
    }
    if (expectingList) {
      const listItem = /^\s*-\s*(\S+)/.exec(rawLine);
      if (listItem) {
        const entityId = listItem[1].replace(/^['"]|['"]$/g, '');
        const bucket = classifyEntity(entityId, currentService, map);
        counts[bucket]++;
        counts.total++;
        if (bucket === 'cloud') countCloud(entityId);
        classified = true;
        expectingList = false;
      }
    }
  }
  flushFallback();
  return counts;
}

/** Per-transport call breakdown across the three scripts of a two-lane export. */
export function countLaneCallsByTransport(
  scripts: Pick<TwoLaneScripts, 'fastScript' | 'slowScript' | 'coordinatorScript'>,
  lights: readonly Light[]
): TransportCallBreakdown {
  const a = countCallsByTransport(scripts.fastScript, lights);
  const b = countCallsByTransport(scripts.slowScript, lights);
  const c = countCallsByTransport(scripts.coordinatorScript, lights);
  const cloudByEntity: Record<string, number> = {};
  for (const part of [a.cloudByEntity, b.cloudByEntity, c.cloudByEntity]) {
    if (!part) continue;
    for (const [entityId, n] of Object.entries(part)) {
      cloudByEntity[entityId] = (cloudByEntity[entityId] ?? 0) + n;
    }
  }
  // the lanes start together, so their times share one clock
  const cloudTimesByEntity: Record<string, number[]> = {};
  for (const part of [a.cloudTimesByEntity, b.cloudTimesByEntity, c.cloudTimesByEntity]) {
    for (const [entityId, times] of Object.entries(part ?? {})) {
      (cloudTimesByEntity[entityId] ??= []).push(...times);
    }
  }
  for (const times of Object.values(cloudTimesByEntity)) times.sort((x, y) => x - y);
  return {
    localFast: a.localFast + b.localFast + c.localFast,
    localSlow: a.localSlow + b.localSlow + c.localSlow,
    cloud: a.cloud + b.cloud + c.cloud,
    relay: a.relay + b.relay + c.relay,
    coordinator: a.coordinator + b.coordinator + c.coordinator,
    total: a.total + b.total + c.total,
    cloudByEntity,
    cloudTimesByEntity
  };
}

/** Exact per-transport call breakdown of what the designer will export. */
export function estimateCallsByTransport(
  effects: Effect[],
  lights: Light[],
  duration: number,
  globalEffects?: GlobalEffect[],
  canvasSize?: { width: number; height: number },
  options: { groupCalls?: boolean; twoLane?: boolean } = {}
): TransportCallBreakdown {
  const gen = new YamlGenerator();
  if (options.twoLane) {
    const scripts = gen.generateTwoLaneScripts(lights, effects, ESTIMATE_CONFIG, duration, globalEffects, canvasSize);
    return countLaneCallsByTransport(scripts, lights);
  }
  const config = options.groupCalls ? { ...ESTIMATE_CONFIG, groupCalls: true } : ESTIMATE_CONFIG;
  const script = gen.generateScriptOnly(lights, effects, config, duration, globalEffects, canvasSize);
  return countCallsByTransport(script, lights);
}

export interface CallEstimateAssessment {
  breakdown: TransportCallBreakdown;
  limits: {
    local: number;
    cloud: number;
    relay: number;
    legacyTotal: number;
  };
  warn: boolean;
  reasons: string[];
  /** Always-shown split, e.g. `local fast 257 / local slow 144 / cloud 52 / relay 20`. */
  splitText: string;
  /** Concise warning text when `warn` is true (empty when healthy). */
  warningText: string;
}

export interface CallEstimateWarningInput {
  breakdown: TransportCallBreakdown;
  lights: readonly Light[];
  duration: number;
  density: LockedDensity;
  /** True for palette-locked planned shows (which use the ~8.5 cues/s locked budget). */
  paletteLocked: boolean;
  /** True when Pulse Lock's opt-in 1.5x higher ceiling is enabled. */
  highCeiling?: boolean;
  /** True when Pulse Lock is active on this show (uses the shared local ceiling instead of the legacy 300 threshold). */
  pulseLockEnabled?: boolean;
  /** True when premade effects are already enabled (avoids telling the user to try Premade effects). */
  premade?: boolean;
}

/** Format the per-transport split string shown next to the total call count. */
export function formatTransportSplit(b: TransportCallBreakdown): string {
  const base = `local fast ${b.localFast} / local slow ${b.localSlow} / cloud ${b.cloud} / relay ${b.relay}`;
  return b.coordinator > 0 ? `${base} / coord ${b.coordinator}` : base;
}

/**
 * Evaluate whether the estimated call counts exceed per-transport limits.
 * Uses the planner's own exported constants as the single source of truth:
 * - Cloud: `CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE` (10/min/device from `.agents/skills/external-service-limits/limits.md`)
 *   plus 2 start/end turn-offs per cloud device (or strip with a cloud scene entity).
 * - Relay: 1 toggle per `LOCKED_PLUG_MIN_SECONDS` (6 s) plus 2 start/end turn-offs per plug.
 * - Local (locked shows): `lockedCueBudget(duration, density)` (or `1.5x` when `highCeiling` is enabled).
 * - Non-locked themes: keep the existing `CALL_ESTIMATE_WARNING_THRESHOLD` (300) total warning alongside cloud/relay checks.
 */
export function evaluateCallEstimateWarning(input: CallEstimateWarningInput): CallEstimateAssessment {
  const { breakdown, duration, density, paletteLocked, highCeiling = false, pulseLockEnabled = false, premade } = input;
  const lights = showLights(input.lights); // a light switched out of the show adds no cloud or relay allowance
  const dur = Math.max(1, duration);

  const cloudDevices = lights.filter(
    l => getTransportType(l) === 'cloud_iot' || !!l.sceneEntityId || !!l.musicModeEntityId
  ).length;
  const relayDevices = lights.filter(l => getLightIntegration(l) === 'relay').length;

  // Map every cloud entity id back to its owning physical device (`light.id`) so a strip's sceneEntityId +
  // musicModeEntityId (or a cloud bulb's entityId + musicModeEntityId) are checked together per physical device.
  const entityToDevice = new Map<string, string>();
  for (const l of lights) {
    if (l.entityId) entityToDevice.set(l.entityId, l.id);
    if (l.sceneEntityId) entityToDevice.set(l.sceneEntityId, l.id);
    if (l.musicModeEntityId) entityToDevice.set(l.musicModeEntityId, l.id);
  }

  const perCloudEntityLimit = Math.ceil((dur / 60) * CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE) + 2;
  const cloudLimit = cloudDevices > 0 ? cloudDevices * perCloudEntityLimit : 0;
  const relayLimit =
    relayDevices > 0
      ? relayDevices * (Math.floor(dur / LOCKED_PLUG_MIN_SECONDS) + 2)
      : 0;

  const lockedBase = lockedCueBudget(dur, density);
  const localLimit = highCeiling ? Math.round(lockedBase * PULSE_HIGH_CEILING_MULTIPLIER) : lockedBase;

  const reasons: string[] = [];
  const cloudEntries = Object.entries(breakdown.cloudByEntity ?? {});
  const cloudTimes = breakdown.cloudTimesByEntity;
  if (cloudTimes) {
    // The published limit is per minute per physical device, so pool all cloud entities belonging to the same light
    // and check every sliding 60 s window (all themes). A song average or unpooled entity split hides a burst.
    const byDevice = new Map<string, { entities: string[]; times: number[] }>();
    for (const [entity, times] of Object.entries(cloudTimes)) {
      const deviceKey = entityToDevice.get(entity) ?? entity;
      let group = byDevice.get(deviceKey);
      if (!group) {
        group = { entities: [], times: [] };
        byDevice.set(deviceKey, group);
      }
      if (!group.entities.includes(entity)) group.entities.push(entity);
      group.times.push(...times);
    }
    const hotCloud = [...byDevice.values()]
      .map(group => {
        const label = group.entities.length === 1 ? group.entities[0] : group.entities.join(' + ');
        return [label, maxCallsInWindow(group.times)] as const;
      })
      .filter(([, most]) => most > CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE)
      .sort((a, b) => b[1] - a[1]);
    if (hotCloud.length > 0) {
      const [label, most] = hotCloud[0];
      const others = hotCloud.length > 1 ? ` (+${hotCloud.length - 1} more cloud ${hotCloud.length === 2 ? 'device' : 'devices'})` : '';
      reasons.push(
        `cloud calls on ${label}: ${most} within ${CLOUD_WINDOW_SECONDS} s exceed the ${CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE}/min/device limit${others}`
      );
    } else if (breakdown.cloud > 0 && cloudDevices === 0) {
      reasons.push(`cloud calls (${breakdown.cloud}) exceed the ${CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE}/min/device limit (${cloudLimit})`);
    }
  } else {
    // A breakdown built by hand has no call times: pool counts per physical device and fall back to the per-song average.
    const byDevice = new Map<string, { entities: string[]; count: number }>();
    for (const [entity, count] of cloudEntries) {
      const deviceKey = entityToDevice.get(entity) ?? entity;
      let group = byDevice.get(deviceKey);
      if (!group) {
        group = { entities: [], count: 0 };
        byDevice.set(deviceKey, group);
      }
      if (!group.entities.includes(entity)) group.entities.push(entity);
      group.count += count;
    }
    const hotCloud = [...byDevice.values()]
      .map(group => [group.entities.length === 1 ? group.entities[0] : group.entities.join(' + '), group.count] as const)
      .filter(([, count]) => count > perCloudEntityLimit)
      .sort((a, b) => b[1] - a[1]);
    if (hotCloud.length > 0) {
      const [label, count] = hotCloud[0];
      reasons.push(
        `cloud calls on ${label} (${count}) exceed the ${CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE}/min/device limit (${perCloudEntityLimit})`
      );
    } else if (breakdown.cloud > 0 && (cloudDevices === 0 || (cloudEntries.length === 0 && breakdown.cloud > cloudLimit))) {
      reasons.push(`cloud calls (${breakdown.cloud}) exceed the ${CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE}/min/device limit (${cloudLimit})`);
    }
  }
  if (breakdown.relay > 0 && breakdown.relay > relayLimit) {
    reasons.push(`relay calls (${breakdown.relay}) exceed the per-song limit (${relayLimit})`);
  }

  const localTotal = breakdown.localFast + breakdown.localSlow;
  if (paletteLocked || pulseLockEnabled) {
    if (localTotal > localLimit) {
      reasons.push(
        paletteLocked
          ? `local calls (${localTotal}) exceed the ${localLimit}-call budget for this song`
          : `local calls (${localTotal}) exceed the ${localLimit}-call Pulse Lock budget for this song`
      );
    }
  } else if (breakdown.total > CALL_ESTIMATE_WARNING_THRESHOLD && reasons.length === 0) {
    reasons.push(
      premade === true
        ? `more than ${CALL_ESTIMATE_WARNING_THRESHOLD}, try Sparse density`
        : `more than ${CALL_ESTIMATE_WARNING_THRESHOLD}, try Sparse density or Premade effects`
    );
  }

  const splitText = formatTransportSplit(breakdown);
  return {
    breakdown,
    limits: {
      local: localLimit,
      cloud: cloudLimit,
      relay: relayLimit,
      legacyTotal: CALL_ESTIMATE_WARNING_THRESHOLD
    },
    warn: reasons.length > 0,
    reasons,
    splitText,
    warningText: reasons.join('; ')
  };
}
