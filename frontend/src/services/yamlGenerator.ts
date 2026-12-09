import type { Light, Effect, ExportConfig, EffectType, GlobalEffect, LifxPulseMode } from '../types/models';
import {
  EffectType as ET,
  SegmentPattern,
  EffectTheme,
  LIFX_PULSE_MODES,
  LightType,
  isGoveeType,
  getTransportType,
  getLightIntegration,
  getLatencyClass,
  TRANSPORT_MIN_CUE_SPACING
} from '../types/models';
import { generateGlobalSpatialEffects } from './crossDeviceEffectGenerator';
import { enforceTransportSpacing } from './transportLimiter';
import { hasSceneEntity } from './stripScenes';
import { lightsNotInShow, showLights } from './lightsInShow';
import { installation } from './installation';
import { DEFAULTS, PATTERNS, isValidScriptPrefix } from './installationSettings';

type YamlValue = string | number;

/** One step of a script, scheduled at an offset (seconds) from script start. */
interface TimedAction {
  time: number;
  /** Lines relative to the sequence list indent; each step starts with "- " or "#". */
  lines: string[];
  lightId?: string;
  /** Every light a coalesced call covers (set only on a grouped call; `lightId` is then the first of them). */
  lightIds?: string[];
}

interface CueBuildOptions {
  significanceFilter: boolean;
  builtInEffectWindows: boolean;
  expandPulses: boolean;
  themesAndSegments: boolean;
  /** Coalesce simultaneous identical `local_lan` calls (see `coalesceCalls`). */
  groupCalls?: boolean;
  /** When set (> 0), cut cues and scheduled stops past this show end time (ADR-009). */
  maxEndTime?: number;
}

/**
 * Export settings the YAML generator understands. `groupCalls` is the call-grouping switch: when true, simultaneous
 * identical service calls to several `local_lan` lights become one call with an `entity_id` list. It is OFF unless a
 * caller sets it, so the legacy export stays byte-identical (`yarn check:generator`). Single-script and
 * single-script-with-automation exports honour it; per-light scripts hold one light each and never group.
 */
export type GeneratorExportConfig = ExportConfig & { groupCalls?: boolean };

/** The two script lanes of the `two-lane` export (ADR-009): `fast` is the Govee LAN strips, `slow` is everything else. */
export type ShowLane = 'fast' | 'slow';

/** Suffix added to the song script id for each lane script. The coordinator keeps the song script id itself. */
export const TWO_LANE_SUFFIX: Readonly<Record<ShowLane, string>> = { fast: '_fast', slow: '_slow' };

/** Longest object id Home Assistant (and the write guard, `PATTERNS.scriptObjectId`) accepts for a script. */
const MAX_SCRIPT_OBJECT_ID = 80;

/** The `two-lane` export: a coordinator that keeps the song script id, plus one script per lane. */
export interface TwoLaneScripts {
  coordinatorScript: string;
  fastScript: string;
  slowScript: string;
  automation: string;
  /** Script object ids (no `script.` prefix): the coordinator is the song script id the automation and the player already use. */
  scriptIds: { coordinator: string; fast: string; slow: string };
  /** Light ids that run in each lane (by latency class; every light has its start and end turn-off in its lane). */
  lanes: Record<ShowLane, string[]>;
}

/** A cue that must survive the significance filter and never become a built-in effect window (note chase, pulse lock, visual concept). */
const isProtectedCue = (effect: Effect): boolean =>
  !!effect.parameters.noteChase
  || !!effect.parameters.colorWord
  || !!(effect.parameters as { pulseLock?: boolean }).pulseLock
  || !!effect.parameters.visualConcept
  || !!effect.parameters.moment;

interface ParsedCall {
  service: string;
  entityId: string;
  /** `  data:` and its entries, verbatim; empty when the call has no data. */
  dataLines: string[];
}

const GROUPABLE_SERVICE = /^- service: ((?:light|lifx)\.[a-z_]+)$/;
const SINGLE_ENTITY = /^    entity_id: ([a-z_]+\.[a-z0-9_]+)$/;

/**
 * Reads the lines of one plain `light.*` / `lifx.*` service call to a single entity. Anything else (comments, several
 * calls in one step, `effect:` data such as a Govee scene, a music mode or a built-in effect) is not groupable and
 * returns null, so scene calls to different entities are never merged.
 */
const parseGroupableCall = (lines: string[]): ParsedCall | null => {
  if (lines.length < 3 || lines[1] !== '  target:') return null;
  const service = GROUPABLE_SERVICE.exec(lines[0]);
  const entity = SINGLE_ENTITY.exec(lines[2]);
  if (!service || !entity) return null;
  const dataLines = lines.slice(3);
  if (dataLines.length > 0 && dataLines[0] !== '  data:') return null;
  if (dataLines.some((line, index) => index > 0 && (!line.startsWith('    ') || line.startsWith('    effect:')))) return null;
  return { service: service[1], entityId: entity[1], dataLines };
};

const STEP_SINGLE_ENTITY = /^ {4}entity_id: ([a-z_]+\.[a-z0-9_]+)$/;
const STEP_LIST_ENTITY = /^ {6}- ([a-z_]+\.[a-z0-9_]+)$/;

/** Every entity a step calls, from the `target.entity_id` of each call in it (single value or list). */
const stepEntityIds = (lines: string[]): string[] =>
  lines.flatMap(line => {
    const match = STEP_SINGLE_ENTITY.exec(line) ?? STEP_LIST_ENTITY.exec(line);
    return match ? [match[1]] : [];
  });

interface CueBuildResult {
  actions: TimedAction[];
  endTime: number;
  /** LIFX lights still running a continuous firmware effect when the cues end. */
  lifxActiveAtEnd: Set<string>;
  /** LIFX lights that use a continuous firmware effect anywhere in the show. */
  lifxContinuousUsers: Set<string>;
}

type Cue =
  | { kind: 'window'; time: number; lightId: string; effectType: EffectType; duration: number }
  | { kind: 'effect'; time: number; lightId: string; effect: Effect };

const yamlString = (value: string): string => JSON.stringify(value);

const ENTITY_ID_PATTERN = /^[a-z_]+\.[a-z0-9_]+$/;

export const isValidEntityId = (value: string | undefined): value is string =>
  typeof value === 'string' && ENTITY_ID_PATTERN.test(value);

/** A usable music-mode mapping: a valid entity id in the `select` domain. Shared with sceneChoreographer. */
export const isMusicModeSelectId = (value: string | undefined): value is string =>
  isValidEntityId(value) && value.startsWith('select.');

/**
 * HA renders templates inside string values, so Jinja delimiters must never reach a script.
 * Removing every brace (not just `{{` pairs) stops input like `{}}{` from reassembling one.
 */
const stripJinja = (value: string): string => value.replace(/[{}\r\n]/g, '').trim();

/** Comments are single YAML lines; a newline would start a new (attacker-controlled) line. */
const oneLine = (value: string): string => value.replace(/[\r\n]+/g, ' ');

const LIFX_PULSE_MODE_SET: ReadonlySet<string> = new Set<LifxPulseMode>(LIFX_PULSE_MODES);
const RGB_LIST = /^\[\d{1,3}, \d{1,3}, \d{1,3}\]$/;

const CLOUD_SPACING = TRANSPORT_MIN_CUE_SPACING.cloud_iot;

/**
 * A later cue on the same LIFX bulb that starts within this many seconds of an effect's window end takes the bulb
 * over (a new effect replaces it; a plain cue stops it first), so no effect_stop is sent at the window end.
 * One second covers the gap between a section end and the next section's first beat.
 */
const LIFX_HANDOVER_GRACE = 1.0;

const isCloudLight = (light: Light): boolean => getTransportType(light) === 'cloud_iot';

const round3 = (value: number): number => Math.round(value * 1000) / 1000;

const channel = (value: number): number =>
  Number.isFinite(value) ? Math.max(0, Math.min(255, Math.round(value))) : 255;

const rgb = (color: { r: number; g: number; b: number }): string =>
  `[${channel(color.r)}, ${channel(color.g)}, ${channel(color.b)}]`;

const toHaBrightness = (percent: number): number =>
  Number.isFinite(percent) ? Math.max(0, Math.min(255, Math.round(percent * 2.55))) : 255;

const SHOW_START_VARIABLE = 'show_start_ts';

/**
 * Writes a script sequence whose waits are anchored to the script start time
 * (ADR-001), so blocking service calls never accumulate drift.
 */
class SequenceWriter {
  private readonly lines: string[] = [];
  private scheduled = 0;

  constructor(private readonly indent: string) {}

  comment(text: string) {
    this.lines.push(`${this.indent}# ${oneLine(text)}`);
  }

  blank() {
    this.lines.push('');
  }

  waitUntil(targetSeconds: number) {
    if (targetSeconds <= this.scheduled + 0.0005) return;
    const target = targetSeconds.toFixed(3);
    this.lines.push(`${this.indent}- delay:`);
    this.lines.push(
      `${this.indent}    seconds: "{{ [0, (${target} - (as_timestamp(now()) - ${SHOW_START_VARIABLE})) | round(3)] | max }}"`
    );
    this.scheduled = targetSeconds;
  }

  action(lines: string[]) {
    for (const line of lines) {
      this.lines.push(line ? `${this.indent}${line}` : '');
    }
  }

  timed(actions: TimedAction[]) {
    for (const action of actions) {
      this.waitUntil(action.time);
      this.action(action.lines);
    }
  }

  toString(): string {
    return `${this.lines.join('\n')}\n`;
  }
}

export class YamlGenerator {
  private warnings: string[] = [];

  /**
   * @param scriptPrefix prefix of every generated script id (settings.scriptPrefix, ADR-008 0.2). The default is the
   * generic settings default, so a bare `new YamlGenerator()` produces the same ids as before.
   */
  constructor(private readonly scriptPrefix: string = DEFAULTS.scriptPrefix) {
    if (!isValidScriptPrefix(scriptPrefix)) throw new Error('scriptPrefix is not a valid script prefix');
  }

  /** Problems found during the most recent generate call (skipped lights, unsafe values). */
  getWarnings(): string[] {
    return [...this.warnings];
  }

  /**
   * Drop lights whose entity IDs are not plain HA object IDs, so nothing unsafe reaches the YAML. Every export mode
   * (single script, automation, per-light, two-lane) and the call estimate start here, so this is also the one
   * exporter choke point for "In show": a light with `inShow === false` gets no cue and no start or end turn-off.
   */
  private usableLights(lights: Light[]): Light[] {
    this.warnings = [];
    this.excludedEntities = new Set();
    for (const light of lightsNotInShow(lights)) {
      this.warnings.push(`Not in show: "${light.name}" (${light.entityId}) is switched off in Step 2, so this export never touches it.`);
      // the light itself and the scene / music-mode entities that drive it
      for (const entity of [light.entityId, light.sceneEntityId, light.musicModeEntityId]) {
        if (entity) this.excludedEntities.add(entity.toLowerCase());
      }
    }
    const inShow = showLights(lights);
    // An in-show light's scene or music-mode entity can be the entity of a light that is not in the show (a shared
    // plug, a copied mapping). Driving it would drive the excluded light, so those two calls are skipped (see
    // `drivesExcludedEntity`) and the user is told.
    for (const light of inShow) {
      for (const [field, entity] of [['scene entity', light.sceneEntityId], ['music mode entity', light.musicModeEntityId]] as const) {
        if (entity && this.excludedEntities.has(entity.toLowerCase())) {
          this.warnings.push(`"${light.name}": its ${field} "${entity}" belongs to a light that is not in the show, so this export skips that ${field} call and never drives it.`);
        }
      }
    }
    return inShow.filter(light => {
      if (isValidEntityId(light.entityId)) return true;
      this.warnings.push(`Skipped "${light.name}": entity ID "${light.entityId}" is not a valid Home Assistant entity ID.`);
      return false;
    });
  }

  /** Entity IDs (lower case) of the lights switched out of the show in the current generate call. */
  private excludedEntities = new Set<string>();

  /** True when a scene or music-mode target is the entity of a light that is not in the show: such a call is never written. */
  private drivesExcludedEntity(entityId: string | undefined): boolean {
    return !!entityId && this.excludedEntities.has(entityId.toLowerCase());
  }

  // Calculate smart transition speed based on timing
  private calculateTransitionSpeed(
    currentTime: number,
    nextEffectTime: number | null,
    isTurningOff: boolean,
    isBeatHit: boolean
  ): number {
    // Instant for turning off and for beat hits
    if (isTurningOff || isBeatHit) {
      return 0;
    }
    
    if (nextEffectTime !== null) {
      const timeUntilNext = nextEffectTime - currentTime;
      // Next cue on this light is a beat-rate hit: no fade
      if (timeUntilNext < 0.25) {
        return 0;
      }
      // If next effect is soon (< 0.5s), use short transition
      if (timeUntilNext < 0.5) {
        return 0.15;
      }
      // Otherwise use smooth transition (up to 0.3s)
      return round3(Math.min(timeUntilNext * 0.6, 0.3));
    }
    
    // No next effect, use default smooth transition
    return 0.3;
  }
  
  // Check if a light supports built-in effects
  private supportsEffects(lightType: LightType): boolean {
    return lightType === LightType.GoveeStrip || 
           lightType === LightType.GoveeBulb || 
           lightType === LightType.LifxBulb;
  }
  
  // Detect if a sequence of effects should use a built-in effect instead
  private detectEffectOpportunity(
    lightId: string,
    effects: Effect[],
    startTime: number,
    endTime: number
  ): { useEffect: boolean; effectType?: EffectType; duration?: number } {
    const lightEffects = effects.filter(e => 
      e.lightId === lightId && 
      e.startTime >= startTime && 
      e.endTime <= endTime &&
      e.type === ET.Color
    );
    
    if (lightEffects.length < 3) {
      return { useEffect: false };
    }
    
    const duration = endTime - startTime;
    const changeRate = lightEffects.length / duration; // changes per second
    
    // If there are rapid color changes (>2 per second), use an effect
    if (changeRate > 2 && duration > 1) {
      // Check if colors are varied (rainbow) or similar (strobe)
      const colors = lightEffects.map(e => e.parameters.color).filter(c => c);
      const uniqueColors = new Set(colors.map(c => `${c!.r},${c!.g},${c!.b}`));
      
      if (uniqueColors.size > 3) {
        // Many different colors = rainbow/colorloop
        return { 
          useEffect: true, 
          effectType: ET.Rainbow, 
          duration 
        };
      } else if (uniqueColors.size <= 2 && changeRate > 3) {
        // Few colors, rapid changes = strobe
        return { 
          useEffect: true, 
          effectType: ET.Strobe, 
          duration 
        };
      }
    }
    
    return { useEffect: false };
  }

  generateAutomationOnly(
    scriptName: string,
    mqttTopic: string
  ): string {
    return this.automationYaml(scriptName, mqttTopic, `script.${this.scriptPrefix}${this.sanitizeScriptName(scriptName)}`);
  }

  private automationYaml(scriptName: string, mqttTopic: string, scriptEntityId: string): string {
    const payload = this.sanitizeScriptName(scriptName);
    let yaml = `alias: ${yamlString(`Christmas Light Show - ${stripJinja(scriptName)}`)}\n`;
    yaml += `trigger:\n`;
    yaml += `  - platform: mqtt\n`;
    yaml += `    topic: ${yamlString(stripJinja(mqttTopic))}\n`;
    yaml += `    payload: ${yamlString(payload)}\n`;
    yaml += `action:\n`;
    yaml += `  - service: script.turn_on\n`;
    yaml += `    target:\n`;
    yaml += `      entity_id: ${scriptEntityId}\n`;
    return yaml;
  }

  generateScriptOnly(
    lights: Light[],
    effects: Effect[],
    config: GeneratorExportConfig,
    duration: number,
    globalEffects?: GlobalEffect[],
    canvasSize?: { width: number; height: number }
  ): string {
    lights = this.usableLights(lights);
    const groupCalls = config.groupCalls === true;
    const prepared = this.prepareEffects(lights, effects, globalEffects, canvasSize);
    const result = this.buildTimedActions(lights, prepared, {
      significanceFilter: true,
      builtInEffectWindows: config.useBuiltInEffects !== false, // Default to true
      expandPulses: true,
      themesAndSegments: false,
      groupCalls,
      maxEndTime: groupCalls && duration > 0 ? duration : undefined
    });

    let yaml = this.scriptHeader(`${config.scriptName} Light Show`);
    const writer = new SequenceWriter('  ');
    this.writeShowBody(writer, lights, result, this.showEndTime(result.endTime, duration), groupCalls);
    yaml += writer.toString();
    return yaml;
  }

  generateAutomation(
    lights: Light[],
    effects: Effect[],
    config: GeneratorExportConfig,
    duration: number,
    globalEffects?: GlobalEffect[],
    canvasSize?: { width: number; height: number }
  ): string {
    lights = this.usableLights(lights);
    const groupCalls = config.groupCalls === true;
    const scriptName = this.sanitizeScriptName(config.scriptName);

    let yaml = `# ========================================\n`;
    yaml += `# COPY EACH SECTION SEPARATELY INTO HOME ASSISTANT UI\n`;
    yaml += `# Generated: ${new Date().toISOString()}\n`;
    yaml += `# Total Duration: ${duration.toFixed(1)} seconds\n`;
    yaml += `# ========================================\n\n`;

    yaml += `# ========================================\n`;
    yaml += `# SECTION 1: AUTOMATION (Copy this into Automation UI)\n`;
    yaml += `# Go to: Settings > Automations > Create > Edit in YAML\n`;
    yaml += `# PASTE ONLY THE LINES BELOW (without "automation:")\n`;
    yaml += `# ========================================\n\n`;
    
    yaml += this.automationYaml(config.scriptName, config.mqttTopic, `script.${this.scriptPrefix}${scriptName}`);
    yaml += `\n`;

    yaml += `# ========================================\n`;
    yaml += `# SECTION 2: SCRIPT (Copy this into Script UI)\n`;
    yaml += `# Go to: Settings > Automations > Scripts tab > Create > Edit in YAML\n`;
    yaml += `# PASTE ONLY THE LINES BELOW (without "script:")\n`;
    yaml += `# ========================================\n\n`;

    const prepared = this.prepareEffects(lights, effects, globalEffects, canvasSize);
    const result = this.buildTimedActions(lights, prepared, {
      significanceFilter: false,
      builtInEffectWindows: false,
      expandPulses: false,
      themesAndSegments: true,
      groupCalls,
      maxEndTime: groupCalls && duration > 0 ? duration : undefined
    });

    yaml += this.scriptHeader(`${config.scriptName} Light Show`);
    const writer = new SequenceWriter('      ');
    this.writeShowBody(writer, lights, result, this.showEndTime(result.endTime, duration), groupCalls);
    yaml += writer.toString();
    return yaml;
  }

  private mapEffectThemeToHA(theme: EffectTheme): string {
    switch (theme) {
      case EffectTheme.Rainbow:
        return 'rainbow';
      case EffectTheme.Colorloop:
        return 'colorloop';
      case EffectTheme.Scroll:
        return 'colorloop'; // Many lights use colorloop for scroll
      case EffectTheme.Strobe:
        return 'colorloop'; // Many lights use colorloop for strobe
      default:
        return 'rainbow';
    }
  }
  
  private mapSegmentPatternToHA(pattern: SegmentPattern): string {
    switch (pattern) {
      case SegmentPattern.Scroll:
        return 'colorloop'; // Many strips use colorloop for scroll
      case SegmentPattern.Strobe:
        return 'colorloop'; // Many strips use colorloop for strobe
      case SegmentPattern.Wave:
        return 'rainbow'; // Wave often uses rainbow
      case SegmentPattern.PianoKeys:
        return 'colorloop'; // Piano keys will use custom sequence, fallback to colorloop
      default:
        return 'colorloop';
    }
  }
  
  private canUseBuiltInSegmentEffect(pattern: SegmentPattern): boolean {
    // Most built-in effects support scroll/strobe, but every-other, wave, and piano keys need custom
    return pattern === SegmentPattern.Scroll || 
           pattern === SegmentPattern.Strobe ||
           pattern === SegmentPattern.Wave;
    // PianoKeys requires custom sequence generation
  }

  private sanitizeScriptName(name: string): string {
    return name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_|_$/g, '');
  }

  /**
   * Format a script for Home Assistant file format
   * Home Assistant expects scripts in /config/scripts/ directory with format:
   * script:
   *   script_id:
   *     alias: "..."
   *     sequence:
   *       - ...
   */
  formatScriptForFile(scriptContent: string, scriptId: string): string {
    if (!PATTERNS.scriptObjectId.test(scriptId)) {
      throw new Error(`Invalid script ID "${scriptId}": must match ${PATTERNS.scriptObjectId}`);
    }
    // The scriptContent should already have alias and sequence
    // We need to wrap it in the script: block with the ID
    // Each line needs to be indented by 4 spaces (2 for script, 2 for script_id)
    const lines = scriptContent.split('\n');
    const indentedLines = lines.map(line => {
      // Skip empty lines
      if (line.trim() === '') return '';
      // Indent by 4 spaces
      return '    ' + line;
    });
    
    return `script:\n  ${scriptId}:\n${indentedLines.join('\n')}`;
  }

  /**
   * Generate script ID from script name and light name
   */
  generateScriptId(scriptName: string, lightName?: string): string {
    const sanitized = this.sanitizeScriptName(scriptName);
    if (lightName) {
      return `${this.scriptPrefix}${sanitized}_${this.sanitizeScriptName(lightName)}`;
    }
    return `${this.scriptPrefix}${sanitized}`;
  }

  /**
   * Generate coordinator script ID
   */
  generateCoordinatorScriptId(scriptName: string): string {
    return `${this.scriptPrefix}${this.sanitizeScriptName(scriptName)}_coordinator`;
  }

  /**
   * Generate per-light scripts with parallel coordinator
   * This creates one script per light for better parallelism
   */
  generatePerLightScripts(
    lights: Light[],
    effects: Effect[],
    config: ExportConfig,
    duration: number,
    globalEffects?: GlobalEffect[],
    canvasSize?: { width: number; height: number }
  ): {
    coordinatorScript: string;
    lightScripts: Array<{ lightId: string; entityId: string; script: string }>;
    automation: string;
  } {
    lights = this.usableLights(lights);
    const scriptName = this.sanitizeScriptName(config.scriptName);
    const prepared = this.prepareEffects(lights, effects, globalEffects, canvasSize);

    // Group effects by light
    const effectsByLight = new Map<string, Effect[]>();
    for (const effect of prepared) {
      if (!effectsByLight.has(effect.lightId)) {
        effectsByLight.set(effect.lightId, []);
      }
      effectsByLight.get(effect.lightId)!.push(effect);
    }

    // Generate script for each light
    const lightScripts: Array<{ lightId: string; entityId: string; script: string }> = [];

    for (const light of lights) {
      const lightEffects = effectsByLight.get(light.id) || [];
      if (lightEffects.length === 0) continue;

      const result = this.buildTimedActions([light], lightEffects, {
        significanceFilter: false,
        builtInEffectWindows: false,
        expandPulses: false,
        themesAndSegments: false
      });

      let yaml = this.scriptHeader(`${config.scriptName} - ${light.name}`);
      const writer = new SequenceWriter('  ');

      writer.comment('Turn off at start');
      this.writeStartOff(writer, [light], result);
      writer.blank();

      writer.timed(result.actions);

      writer.blank();
      writer.comment('Turn off at end');
      const endTime = duration > 0 ? duration : result.endTime;
      writer.waitUntil(endTime);
      this.writeEndOff(writer, [light], result, endTime);

      yaml += writer.toString();
      lightScripts.push({
        lightId: light.id,
        entityId: light.entityId,
        script: yaml
      });
    }

    // Cloud lights with their own script are turned off there (paced); never twice.
    const scriptedLightIds = new Set(lightScripts.map(ls => ls.lightId));
    const coordinatorOffLights = lights.filter(light => !(isCloudLight(light) && scriptedLightIds.has(light.id)));

    // Generate coordinator script
    let coordinatorYaml = this.scriptHeader(`${config.scriptName} Light Show (Coordinator)`);
    const coordinator = new SequenceWriter('  ');
    coordinator.comment('Turn off all lights at start');
    for (const light of coordinatorOffLights) {
      coordinator.action(this.turnOffLines(light));
    }
    coordinator.blank();
    coordinator.comment('Start all light scripts in parallel');
    if (lightScripts.length > 0) {
      const parallel = ['- parallel:'];
      for (const lightScript of lightScripts) {
        const light = lights.find(l => l.id === lightScript.lightId);
        if (!light) continue;
        parallel.push(
          `    - service: script.turn_on`,
          `      target:`,
          `        entity_id: script.${this.scriptPrefix}${scriptName}_${this.sanitizeScriptName(light.name)}`
        );
      }
      coordinator.action(parallel);
    }
    coordinator.blank();
    coordinator.comment('Wait for show to complete');
    coordinator.waitUntil(duration);
    coordinator.blank();
    coordinator.comment('Turn off all lights at end');
    this.writePacedOff(
      coordinator,
      coordinatorOffLights.map(light => ({ light, notBefore: duration, lines: this.turnOffLines(light) })),
      duration
    );
    coordinatorYaml += coordinator.toString();

    const automationYaml = this.automationYaml(config.scriptName, config.mqttTopic, `script.${this.scriptPrefix}${scriptName}_coordinator`);

    return {
      coordinatorScript: coordinatorYaml,
      lightScripts,
      automation: automationYaml
    };
  }

  /**
   * Two lanes are separate scripts with no ordering between them. A fast-lane strip's music-mode select or scene call
   * (a cloud entity) runs in the SLOW lane, where it can lag by the cloud spacing (2 s) or more, so it can land after
   * the strip's NEXT fast-lane cue and silently undo it. The exporter cannot order two scripts, and moving cues would
   * change the show, so it warns instead (ADR-009): one warning per strip with the first place and the count.
   */
  private warnLaneRaces(
    actions: TimedAction[],
    lightsById: Map<string, Light>,
    laneOfStep: (step: TimedAction) => ShowLane,
    laneOfLight: (light: Light) => ShowLane
  ): void {
    const idsOf = (step: TimedAction): string[] => step.lightIds ?? (step.lightId ? [step.lightId] : []);
    const fastTimes = new Map<string, number[]>();
    const slowOfFast: Array<{ lightId: string; time: number }> = [];
    for (const step of actions) {
      const lane = laneOfStep(step);
      for (const lightId of idsOf(step)) {
        const owner = lightsById.get(lightId);
        if (!owner || laneOfLight(owner) !== 'fast') continue;
        if (lane === 'fast') {
          const list = fastTimes.get(lightId) ?? [];
          list.push(step.time);
          fastTimes.set(lightId, list);
        } else {
          slowOfFast.push({ lightId, time: step.time });
        }
      }
    }
    const races = new Map<string, { first: number; next: number; count: number }>();
    for (const { lightId, time } of slowOfFast) {
      const next = (fastTimes.get(lightId) ?? []).filter(t => t > time + 1e-6).sort((a, b) => a - b)[0];
      if (next === undefined || next - time >= CLOUD_SPACING) continue;
      const known = races.get(lightId);
      if (known) known.count++;
      else races.set(lightId, { first: time, next, count: 1 });
    }
    for (const [lightId, race] of races) {
      const light = lightsById.get(lightId);
      this.warnings.push(
        `Two lanes: "${light?.name ?? lightId}" has ${race.count} music-mode or scene call${race.count === 1 ? '' : 's'} (slow lane) followed by a fast-lane cue less than ${CLOUD_SPACING} s later ` +
        `(first at ${round3(race.first)} s, next cue ${round3(race.next)} s). The slow lane can lag, so the music mode may land after that cue and undo it. ` +
        `Leave ${CLOUD_SPACING} s or more after a music-mode or scene cue, or export as a single script.`
      );
    }
  }

  /** Script object id (no `script.` prefix) of one lane script: the song script id plus the lane suffix. */
  generateLaneScriptId(scriptName: string, lane: ShowLane): string {
    return `${this.generateScriptId(scriptName)}${TWO_LANE_SUFFIX[lane]}`;
  }

  /**
   * Two-lane export (ADR-009): the same grouped call set as the single script, split into a FAST lane script (Govee
   * LAN strips, latency class `fast`) and a SLOW lane script (LIFX lamps, cloud and relay lights, unknown
   * integrations), plus a coordinator that keeps the song script id and starts both lanes together with a
   * fire-and-forget `script.turn_on` in one `parallel` block. Home Assistant awaits every service call in a script, so
   * a ~360 ms LIFX call can now delay only the slow lane.
   *
   * Cues are built once for the whole show, exactly as `generateScriptOnly` builds them with `groupCalls` on, and are
   * then split by lane. A step goes to the fast lane only when every entity it calls belongs to a fast light, so a
   * strip's scene or music-mode entity (wez, a select) never slows the fast lane. Calls keep their absolute times:
   * every lane waits against its own `show_start_ts` (ADR-001), captured when the lane script starts. Each lane writes
   * the start and end turn-offs of its own lights and waits for the same show end time.
   */
  generateTwoLaneScripts(
    lights: Light[],
    effects: Effect[],
    config: ExportConfig,
    duration: number,
    globalEffects?: GlobalEffect[],
    canvasSize?: { width: number; height: number }
  ): TwoLaneScripts {
    lights = this.usableLights(lights);
    const prepared = this.prepareEffects(lights, effects, globalEffects, canvasSize);
    const result = this.buildTimedActions(lights, prepared, {
      significanceFilter: true,
      builtInEffectWindows: config.useBuiltInEffects !== false,
      expandPulses: true,
      themesAndSegments: false,
      groupCalls: true,
      maxEndTime: duration > 0 ? duration : undefined
    });
    const endTime = this.showEndTime(result.endTime, duration);

    const laneOfLight = (light: Light): ShowLane => (getLatencyClass(light) === 'fast' ? 'fast' : 'slow');
    const laneByEntity = new Map(lights.map(light => [light.entityId, laneOfLight(light)]));
    const lightsById = new Map(lights.map(light => [light.id, light]));
    const laneOfStep = (step: TimedAction): ShowLane => {
      const entities = stepEntityIds(step.lines);
      if (entities.length === 0) {
        const owner = step.lightId ? lightsById.get(step.lightId) : undefined;
        return owner ? laneOfLight(owner) : 'slow';
      }
      return entities.every(entity => laneByEntity.get(entity) === 'fast') ? 'fast' : 'slow';
    };

    this.warnLaneRaces(result.actions, lightsById, laneOfStep, laneOfLight);

    const scriptIds = {
      coordinator: this.generateScriptId(config.scriptName),
      fast: this.generateLaneScriptId(config.scriptName, 'fast'),
      slow: this.generateLaneScriptId(config.scriptName, 'slow')
    };
    for (const id of Object.values(scriptIds)) {
      if (id.length > MAX_SCRIPT_OBJECT_ID) {
        this.warnings.push(`Script id "${id}" is longer than ${MAX_SCRIPT_OBJECT_ID} characters; Home Assistant and the write guard will refuse it. Shorten the script name.`);
      }
    }

    const laneScript = (lane: ShowLane, label: string): string => {
      const laneLights = lights.filter(light => laneOfLight(light) === lane);
      const laneResult: CueBuildResult = { ...result, actions: result.actions.filter(step => laneOfStep(step) === lane) };
      const writer = new SequenceWriter('  ');
      writer.comment(`${label} lane: ${laneLights.length} light${laneLights.length === 1 ? '' : 's'}`);
      this.writeShowBody(writer, laneLights, laneResult, endTime, true);
      // A lane with no lights and no end time would be an empty sequence, which Home Assistant rejects.
      if (!/^ {2}- /m.test(writer.toString())) writer.action(['- delay:', '    seconds: 0']);
      return this.scriptHeader(`${config.scriptName} Light Show (${label} lane)`) + writer.toString();
    };

    const coordinator = new SequenceWriter('  ');
    coordinator.comment('Start both lanes together (fire-and-forget); a slow call can only delay the slow lane');
    coordinator.action([
      '- parallel:',
      '    - service: script.turn_on',
      '      target:',
      `        entity_id: script.${scriptIds.fast}`,
      '    - service: script.turn_on',
      '      target:',
      `        entity_id: script.${scriptIds.slow}`
    ]);
    coordinator.blank();
    coordinator.comment('Stay running until the show ends; each lane turns its own lights off');
    coordinator.waitUntil(endTime);

    return {
      coordinatorScript: this.scriptHeader(`${config.scriptName} Light Show`) + coordinator.toString(),
      fastScript: laneScript('fast', 'Fast'),
      slowScript: laneScript('slow', 'Slow'),
      automation: this.automationYaml(config.scriptName, config.mqttTopic, `script.${scriptIds.coordinator}`),
      scriptIds,
      lanes: {
        fast: lights.filter(light => laneOfLight(light) === 'fast').map(light => light.id),
        slow: lights.filter(light => laneOfLight(light) === 'slow').map(light => light.id)
      }
    };
  }

  // ---------------------------------------------------------------------------
  // Shared cue building
  // ---------------------------------------------------------------------------

  private scriptHeader(alias: string): string {
    let yaml = `alias: ${yamlString(stripJinja(alias))}\n`;
    yaml += `mode: restart\n`;
    yaml += `variables:\n`;
    yaml += `  ${SHOW_START_VARIABLE}: "{{ as_timestamp(now()) }}"\n`;
    yaml += `sequence:\n`;
    return yaml;
  }

  private showEndTime(lastCueEnd: number, duration: number): number {
    return duration > 0 ? Math.min(lastCueEnd, duration) : lastCueEnd;
  }

  /** Start-of-show off block, every timed cue, then an end-of-show off block. */
  private writeShowBody(writer: SequenceWriter, lights: Light[], result: CueBuildResult, endTime: number, groupCalls = false) {
    writer.comment('Turn off all lights at start');
    this.writeStartOff(writer, lights, result, groupCalls);
    writer.blank();

    writer.timed(result.actions);
    writer.waitUntil(endTime);

    writer.blank();
    writer.comment('Turn off all lights at end');
    this.writeEndOff(writer, lights, result, endTime, groupCalls);
  }

  private cueTimesByLight(actions: TimedAction[]): { first: Map<string, number>; last: Map<string, number> } {
    const first = new Map<string, number>();
    const last = new Map<string, number>();
    for (const action of actions) {
      for (const lightId of action.lightIds ?? (action.lightId ? [action.lightId] : [])) {
        if (!first.has(lightId) || action.time < first.get(lightId)!) first.set(lightId, action.time);
        if (!last.has(lightId) || action.time > last.get(lightId)!) last.set(lightId, action.time);
      }
    }
    return { first, last };
  }

  /**
   * Call grouping (`groupCalls`): merge simultaneous, identical `light.*` / `lifx.*` calls to `local_lan` lights of
   * the SAME integration (`govee_lan` strips with `govee_lan` strips; `lifx` lamps with `lifx` lamps) into one call
   * with an `entity_id` list. Home Assistant awaits the slowest entity of a call, so integrations are never mixed
   * (a ~360 ms LIFX lamp must never share a call with ~22 ms Govee LAN strips). At the same timestamp, `fast` local
   * calls (`govee_lan`) are ordered ahead of `slow` local calls (`lifx`), which are ordered ahead of `relay_switch`
   * and `cloud_iot` calls. `cloud_iot`, `relay_switch`, unknown integrations, scene / `effect:` calls and multi-call
   * steps pass through untouched.
   *
   * "Simultaneous" means the same millisecond (`round3`, the precision the script's delays are written at). A merged
   * call sits where its first member was; a call is never merged into a step that would move it ahead of an earlier
   * step for the same light, so each light's own order is preserved. Pure: the input steps are not modified.
   */
  private coalesceCalls(steps: TimedAction[], lightsMap: Map<string, Light>): TimedAction[] {
    const stepMeta = (step: TimedAction): { groupIntegration: 'govee_lan' | 'lifx' | null; priority: number } => {
      const light = step.lightId ? lightsMap.get(step.lightId) : undefined;
      if (!light || getTransportType(light) !== 'local_lan') return { groupIntegration: null, priority: 2 };
      const entities = stepEntityIds(step.lines);
      if (entities.some(entity => entity !== light.entityId)) return { groupIntegration: null, priority: 2 };
      const integration = getLightIntegration(light);
      const fast = getLatencyClass(light) === 'fast';
      const groupIntegration = integration === 'govee_lan' || integration === 'lifx' ? integration : null;
      return { groupIntegration, priority: fast ? 0 : 1 };
    };
    const ordered = steps
      .map((step, index) => ({ step, index, millis: Math.round(step.time * 1000), ...stepMeta(step) }))
      .sort((a, b) => a.millis - b.millis || a.priority - b.priority || a.index - b.index);

    // Priority only orders DIFFERENT lights within a millisecond. One light's own steps keep their original order:
    // a step with a worse priority (its music-mode select, say) must not be overtaken by a later, better-priority
    // step of the same light. The positions that light's steps occupy are kept; only which of its steps sits in
    // which position is put back into original order.
    for (let start = 0; start < ordered.length; ) {
      let end = start + 1;
      while (end < ordered.length && ordered[end].millis === ordered[start].millis) end++;
      const positionsByLight = new Map<string, number[]>();
      for (let i = start; i < end; i++) {
        const lightId = ordered[i].step.lightId;
        if (lightId === undefined) continue;
        const positions = positionsByLight.get(lightId);
        if (positions) positions.push(i);
        else positionsByLight.set(lightId, [i]);
      }
      for (const positions of positionsByLight.values()) {
        if (positions.length < 2) continue;
        const items = positions.map(i => ordered[i]).sort((a, b) => a.index - b.index);
        positions.forEach((position, k) => { ordered[position] = items[k]; });
      }
      start = end;
    }

    interface Group { at: number; entities: Set<string>; lightIds: string[]; call: ParsedCall }
    const out: TimedAction[] = [];
    const merged = new Map<number, Group>();
    let millis: number | null = null;
    let groups = new Map<string, Group>();
    let lastAt = new Map<string, number>();

    for (const { step, millis: stepMillis, groupIntegration } of ordered) {
      if (stepMillis !== millis) {
        millis = stepMillis;
        groups = new Map();
        lastAt = new Map();
      }
      const call = groupIntegration ? parseGroupableCall(step.lines) : null;
      if (call && groupIntegration) {
        const key = `${groupIntegration}\n${call.service}\n${call.dataLines.join('\n')}`;
        const group = groups.get(key);
        const earlier = step.lightId === undefined ? -1 : lastAt.get(step.lightId) ?? -1;
        if (group && !group.entities.has(call.entityId) && earlier < group.at) {
          group.entities.add(call.entityId);
          if (step.lightId) {
            group.lightIds.push(step.lightId);
            lastAt.set(step.lightId, group.at);
          }
          if (group.entities.size === 2) merged.set(group.at, group);
          continue;
        }
        groups.set(key, { at: out.length, entities: new Set([call.entityId]), lightIds: step.lightId ? [step.lightId] : [], call });
      }
      if (step.lightId) lastAt.set(step.lightId, out.length);
      out.push(step);
    }

    return out.map((step, index) => {
      const group = merged.get(index);
      if (!group) return step;
      const entities = [...group.entities].sort();
      return {
        ...step,
        lightIds: group.lightIds,
        lines: [
          `- service: ${group.call.service}`,
          `  target:`,
          `    entity_id:`,
          ...entities.map(entity => `      - ${entity}`),
          ...group.call.dataLines
        ]
      };
    });
  }

  /** Writes the steps of an off block, grouped when `groupCalls` is on (all steps share one timestamp). */
  private writeOffSteps(writer: SequenceWriter, steps: TimedAction[], lights: Light[], groupCalls: boolean) {
    const ready = groupCalls ? this.coalesceCalls(steps, new Map(lights.map(light => [light.id, light]))) : steps;
    for (const step of ready) writer.action(step.lines);
  }

  /** A cloud light whose first cue lands within the rate-limit window skips the t=0 turn_off. */
  private writeStartOff(writer: SequenceWriter, lights: Light[], result: CueBuildResult, groupCalls = false) {
    const { first } = this.cueTimesByLight(result.actions);
    if (groupCalls) {
      const steps: TimedAction[] = [];
      for (const light of lights) {
        const firstCue = first.get(light.id);
        if (isCloudLight(light) && firstCue !== undefined && firstCue < CLOUD_SPACING) {
          steps.push({ time: 0, lightId: light.id, lines: [`# ${oneLine(`${light.entityId}: cloud light, first cue within ${CLOUD_SPACING}s, start turn_off skipped`)}`] });
          continue;
        }
        if (result.lifxContinuousUsers.has(light.id)) {
          steps.push({ time: 0, lightId: light.id, lines: this.serviceCall('lifx.effect_stop', light.entityId) });
        }
        steps.push({ time: 0, lightId: light.id, lines: this.turnOffLines(light) });
      }
      this.writeOffSteps(writer, steps, lights, true);
      return;
    }
    for (const light of lights) {
      const firstCue = first.get(light.id);
      if (isCloudLight(light) && firstCue !== undefined && firstCue < CLOUD_SPACING) {
        writer.comment(`${light.entityId}: cloud light, first cue within ${CLOUD_SPACING}s, start turn_off skipped`);
        continue;
      }
      if (result.lifxContinuousUsers.has(light.id)) {
        writer.action(this.serviceCall('lifx.effect_stop', light.entityId));
      }
      writer.action(this.turnOffLines(light));
    }
  }

  private writeEndOff(writer: SequenceWriter, lights: Light[], result: CueBuildResult, endTime: number, groupCalls = false) {
    const { last } = this.cueTimesByLight(result.actions);
    this.writePacedOff(
      writer,
      lights.map(light => {
        const lastCue = last.get(light.id);
        const stopped = result.lifxActiveAtEnd.has(light.id);
        const parts = stopped
          ? [this.serviceCall('lifx.effect_stop', light.entityId), this.turnOffLines(light)]
          : [this.turnOffLines(light)];
        return {
          light,
          notBefore: isCloudLight(light) && lastCue !== undefined ? lastCue + CLOUD_SPACING : endTime,
          lines: parts.flat(),
          parts
        };
      }),
      endTime,
      groupCalls
    );
  }

  /**
   * End-of-show turn-offs. Local and relay lights go at `endTime`; cloud lights wait until their
   * own rate-limit window has passed and are spaced from each other by the cloud cue spacing.
   * With `groupCalls`, identical `local_lan` turn-offs share one call and go ahead of the relay ones.
   */
  private writePacedOff(
    writer: SequenceWriter,
    entries: Array<{ light: Light; notBefore: number; lines: string[]; parts?: string[][] }>,
    endTime: number,
    groupCalls = false
  ) {
    const cloud = entries.filter(e => isCloudLight(e.light)).sort((a, b) => a.notBefore - b.notBefore);
    if (groupCalls) {
      const steps: TimedAction[] = entries
        .filter(entry => !isCloudLight(entry.light))
        .flatMap(entry => (entry.parts ?? [entry.lines]).map(lines => ({ time: 0, lightId: entry.light.id, lines })));
      this.writeOffSteps(writer, steps, entries.map(entry => entry.light), true);
    } else {
      for (const entry of entries) {
        if (!isCloudLight(entry.light)) writer.action(entry.lines);
      }
    }
    let previous = Number.NEGATIVE_INFINITY;
    for (const entry of cloud) {
      const at = round3(Math.max(endTime, entry.notBefore, previous + CLOUD_SPACING));
      writer.waitUntil(at);
      writer.action(entry.lines);
      previous = at;
    }
  }

  /** Expand global spatial effects, drop effects for unknown lights, and apply transport rate limits. */
  private prepareEffects(
    lights: Light[],
    effects: Effect[],
    globalEffects?: GlobalEffect[],
    canvasSize?: { width: number; height: number }
  ): Effect[] {
    let combined = effects;
    if (globalEffects && globalEffects.length > 0 && canvasSize) {
      const generated = globalEffects.flatMap(ge => generateGlobalSpatialEffects(lights, ge, canvasSize));
      // Global effects replace individual effects during their window
      const filtered = effects.filter(effect =>
        !globalEffects.some(ge => effect.startTime < ge.endTime && effect.endTime > ge.startTime)
      );
      combined = [...filtered, ...generated];
    }
    const lightIds = new Set(lights.map(l => l.id));
    return enforceTransportSpacing(combined.filter(e => lightIds.has(e.lightId)), lights);
  }

  private hasNativeEffect(light: Light, effect: Effect): boolean {
    if (light.type === LightType.GeenioSocket) return false;
    const p = effect.parameters;
    return (!!p.lifxEffect && light.type === LightType.LifxBulb) ||
      (!!p.goveeMusicMode && isGoveeType(light.type)) ||
      !!p.nativeEffectName;
  }

  /**
   * Keep only effects that are a visible change from the previous state of the same light.
   * Native effects, beat hits, and on/off changes are always kept.
   */
  private filterSignificant(sortedEffects: Effect[], lightsMap: Map<string, Light>): Effect[] {
    const activeEffects: Effect[] = [];
    const lastLightState: Record<string, { brightness: number, color?: { r: number, g: number, b: number } }> = {};

    for (const effect of sortedEffects) {
      const light = lightsMap.get(effect.lightId);
      if (!light) continue;

      if (this.hasNativeEffect(light, effect)) {
        activeEffects.push(effect);
        delete lastLightState[effect.lightId];
        continue;
      }

      // Note-chase and pulse-lock cues are the whole point of their pass: never filtered as insignificant.
      if (isProtectedCue(effect)) {
        activeEffects.push(effect);
        delete lastLightState[effect.lightId];
        continue;
      }

      if (!effect.parameters.beatBlinkEnabled) {
        // Skip very dim lights (unless it's a pulse effect)
        if (effect.type !== ET.OnOff && effect.parameters.brightness && effect.parameters.brightness < 15 && !effect.parameters.pulseSpeed) {
          continue;
        }

        // Check if this effect is significantly different from the last one for this light
        const lastState = lastLightState[effect.lightId];
        if (lastState && effect.type !== ET.OnOff) {
          const brightnessDiff = Math.abs((effect.parameters.brightness || 0) - lastState.brightness);

          // Skip if brightness change is too small (< 15 points)
          if (brightnessDiff < 15) {
            // Also check color change
            if (effect.parameters.color && lastState.color) {
              const colorDiff = Math.abs(effect.parameters.color.r - lastState.color.r) +
                               Math.abs(effect.parameters.color.g - lastState.color.g) +
                               Math.abs(effect.parameters.color.b - lastState.color.b);

              // Skip if color change is also too small
              if (colorDiff < 100) {
                continue;
              }
            } else if (!effect.parameters.color) {
              // No significant change, skip it
              continue;
            }
          }
        }
      }

      activeEffects.push(effect);
      lastLightState[effect.lightId] = {
        brightness: effect.parameters.brightness || 100,
        color: effect.parameters.color
      };
    }

    return activeEffects;
  }

  /** Replace bursts of rapid color changes with one built-in light effect (3 s windows). */
  private detectEffectWindows(
    effects: Effect[],
    lightsMap: Map<string, Light>
  ): { windows: Array<{ time: number; lightId: string; effectType: EffectType; duration: number }>; replaced: Set<Effect> } {
    const effectWindows = new Map<string, Array<{ start: number; end: number; effects: Effect[] }>>();
    const windowSize = 3;

    // A window that touches a chase or pulse-lock cue is never turned into a built-in effect, so a chase range stays a chase.
    const chaseWindows = new Set<string>();
    for (const effect of effects) {
      if (!isProtectedCue(effect)) continue;
      const first = Math.floor(effect.startTime / windowSize);
      const last = Math.floor(Math.max(effect.startTime, effect.endTime - 1e-6) / windowSize);
      for (let index = first; index <= last; index++) chaseWindows.add(`${effect.lightId}:${index * windowSize}`);
    }

    for (const effect of effects) {
      if (effect.type !== ET.Color || effect.parameters.beatBlinkEnabled || isProtectedCue(effect)) continue;
      const light = lightsMap.get(effect.lightId);
      if (!light || !this.supportsEffects(light.type) || this.hasNativeEffect(light, effect)) continue;

      if (!effectWindows.has(effect.lightId)) {
        effectWindows.set(effect.lightId, []);
      }
      const windows = effectWindows.get(effect.lightId)!;
      const windowStart = Math.floor(effect.startTime / windowSize) * windowSize;
      if (chaseWindows.has(`${effect.lightId}:${windowStart}`)) continue;
      let window = windows.find(w => w.start === windowStart);
      if (!window) {
        window = { start: windowStart, end: windowStart + windowSize, effects: [] };
        windows.push(window);
      }
      window.effects.push(effect);
    }

    const result: Array<{ time: number; lightId: string; effectType: EffectType; duration: number }> = [];
    const replaced = new Set<Effect>();
    for (const [lightId, windows] of effectWindows.entries()) {
      for (const window of windows) {
        const opportunity = this.detectEffectOpportunity(lightId, window.effects, window.start, window.end);
        if (opportunity.useEffect && opportunity.effectType) {
          result.push({
            time: window.start,
            lightId,
            effectType: opportunity.effectType,
            duration: opportunity.duration || window.end - window.start
          });
          window.effects.forEach(e => replaced.add(e));
        }
      }
    }
    return { windows: result, replaced };
  }

  /**
   * Turn effects into time-stamped script steps across all lights in chronological order.
   * Each cue fires at its own scheduled time; waiting never targets the same light's next cue.
   */
  private buildTimedActions(lights: Light[], effects: Effect[], opts: CueBuildOptions): CueBuildResult {
    const lightsMap = new Map(lights.map(l => [l.id, l]));
    let sorted = effects
      .filter(e => lightsMap.has(e.lightId))
      .sort((a, b) => a.startTime - b.startTime);

    if (opts.significanceFilter) {
      sorted = this.filterSignificant(sorted, lightsMap);
    }

    const cues: Cue[] = [];
    let replaced = new Set<Effect>();
    if (opts.builtInEffectWindows) {
      const detected = this.detectEffectWindows(sorted, lightsMap);
      replaced = detected.replaced;
      cues.push(...detected.windows.map(w => ({ kind: 'window' as const, ...w })));
    }
    for (const effect of sorted) {
      if (!replaced.has(effect)) {
        cues.push({ kind: 'effect', time: effect.startTime, lightId: effect.lightId, effect });
      }
    }
    cues.sort((a, b) => a.time - b.time);

    // Next cue time on the same light, for transition sizing only
    const nextTimeForCue = new Map<Cue, number | null>();
    const lastCueForLight = new Map<string, Cue>();
    for (const cue of cues) {
      const previous = lastCueForLight.get(cue.lightId);
      if (previous) nextTimeForCue.set(previous, cue.time);
      lastCueForLight.set(cue.lightId, cue);
    }

    const actions: TimedAction[] = [];
    const lifxActive = new Set<string>();
    const lifxContinuousUsers = new Set<string>();
    let endTime = 0;
    const cap = opts.maxEndTime !== undefined && opts.maxEndTime > 0 ? opts.maxEndTime : undefined;
    let currentLightId: string | undefined;
    const push = (time: number, lines: string[]) => {
      if (cap !== undefined && time >= cap) return;
      actions.push({ time, lines, lightId: currentLightId });
    };

    const stopLifxIfRunning = (light: Light, time: number) => {
      if (lifxActive.has(light.id)) {
        if (cap !== undefined && time >= cap) return;
        push(time, this.serviceCall('lifx.effect_stop', light.entityId));
        lifxActive.delete(light.id);
      }
    };

    for (const cue of cues) {
      const light = lightsMap.get(cue.lightId);
      if (!light) continue;
      if (cap !== undefined && cue.time >= cap) continue;
      currentLightId = light.id;

      if (cue.kind === 'window') {
        stopLifxIfRunning(light, cue.time);
        const effectName = cue.effectType === ET.Rainbow ? 'rainbow' :
                          cue.effectType === ET.Strobe ? 'colorloop' : // Many lights use 'colorloop' for strobe
                          cue.effectType === ET.Colorloop ? 'colorloop' :
                          'rainbow'; // Default
        push(cue.time, this.serviceCall('light.turn_on', light.entityId, [
          ['effect', yamlString(effectName)],
          ['brightness', 255]
        ]));
        endTime = Math.max(endTime, cue.time + cue.duration);
        continue;
      }

      const effect = cue.effect;
      endTime = Math.max(endTime, effect.endTime);

      const native = this.nativeEffectLines(light, effect);
      if (native) {
        if (native.lifx === null) stopLifxIfRunning(light, effect.startTime);
        for (const callLines of native.steps ?? [native.lines]) {
          push(effect.startTime, callLines);
        }
        if (native.lifx === null) continue;
        if (native.lifx === 'continuous') lifxContinuousUsers.add(light.id);
        // A new LIFX effect replaces any running one. One that would run past its window is stopped at the window
        // end, unless a later cue on this bulb takes over close to it.
        lifxActive.delete(light.id);
        if (native.lifx === 'continuous' || native.runsPastWindow) {
          lifxActive.add(light.id);
          const rawNext = nextTimeForCue.get(cue) ?? null;
          const next = rawNext !== null && (cap === undefined || rawNext < cap) ? rawNext : null;
          if (next === null || next > effect.endTime + LIFX_HANDOVER_GRACE) {
            if (cap === undefined || effect.endTime < cap) {
              stopLifxIfRunning(light, effect.endTime);
            }
          }
        }
        continue;
      }

      stopLifxIfRunning(light, effect.startTime);
      const transition = this.transitionFor(light, effect, nextTimeForCue.get(cue) ?? null);

      if (opts.themesAndSegments && this.pushThemeOrSegmentActions(light, effect, transition, push)) {
        continue;
      }

      if (opts.expandPulses && this.isExpandablePulse(light, effect)) {
        this.pushPulseActions(light, effect, push);
        continue;
      }

      push(effect.startTime, this.regularEffectLines(light, effect, transition));
    }

    // Stable sort keeps same-time steps in insertion order (effect_stop before the cue)
    actions.sort((a, b) => a.time - b.time);

    if (opts.groupCalls) {
      return { actions: this.coalesceCalls(actions, lightsMap), endTime, lifxActiveAtEnd: lifxActive, lifxContinuousUsers };
    }
    return { actions, endTime, lifxActiveAtEnd: lifxActive, lifxContinuousUsers };
  }

  private transitionFor(light: Light, effect: Effect, nextEffectTime: number | null): number {
    if (light.type === LightType.GeenioSocket) return 0;
    if (effect.parameters.transition !== undefined) return round3(Math.max(0, effect.parameters.transition));
    const isTurningOff = effect.type === ET.OnOff && !effect.parameters.state;
    return this.calculateTransitionSpeed(
      effect.startTime,
      nextEffectTime,
      isTurningOff,
      !!effect.parameters.beatBlinkEnabled
    );
  }

  private serviceCall(service: string, entityId: string, data?: Array<[string, YamlValue]>): string[] {
    const lines = [`- service: ${service}`, `  target:`, `    entity_id: ${entityId}`];
    const entries = (data ?? [])
      .map(([key, value]) => [key, this.formatValue(key, value)] as const)
      .filter((entry): entry is readonly [string, string] => entry[1] !== null);
    if (entries.length > 0) {
      lines.push(`  data:`);
      for (const [key, value] of entries) {
        lines.push(`    ${key}: ${value}`);
      }
    }
    return lines;
  }

  /**
   * Render one service-data value. Non-finite numbers are dropped; strings must be an RGB list
   * from `rgb()`, a LIFX pulse mode, or are emitted as a Jinja-free quoted string.
   */
  private formatValue(key: string, value: YamlValue): string | null {
    if (typeof value === 'number') {
      if (Number.isFinite(value)) return String(value);
      this.warnings.push(`Dropped a non-numeric "${key}" value from the export.`);
      return null;
    }
    if (key === 'rgb_color' && RGB_LIST.test(value)) return value;
    if (key === 'mode') return LIFX_PULSE_MODE_SET.has(value) ? value : 'strobe';
    let text = value;
    if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
      try {
        const parsed: unknown = JSON.parse(text);
        if (typeof parsed === 'string') text = parsed;
      } catch {
        // not a JSON string literal: quote the raw text below
      }
    }
    return yamlString(stripJinja(text));
  }

  private turnOffLines(light: Light): string[] {
    const isSwitch = light.type === LightType.GeenioSocket;
    // Only add transition for lights, not switches
    return this.serviceCall(
      `${isSwitch ? 'switch' : 'light'}.turn_off`,
      light.entityId,
      isSwitch ? undefined : [['transition', 0]]
    );
  }

  /** Govee scenes, Govee music modes, and LIFX firmware effects. */
  private nativeEffectLines(
    light: Light,
    effect: Effect
  ): { lines: string[]; steps?: string[][]; lifx: 'continuous' | 'finite' | null; runsPastWindow?: boolean } | null {
    if (!this.hasNativeEffect(light, effect)) return null;

    const p = effect.parameters;
    const brightness = p.brightness !== undefined ? toHaBrightness(p.brightness) : 255;

    if (p.lifxEffect && light.type === LightType.LifxBulb) {
      if (p.lifxEffect === 'pulse') {
        const period = typeof p.lifxPeriod === 'number' && Number.isFinite(p.lifxPeriod) && p.lifxPeriod > 0 ? p.lifxPeriod : 0.5;
        const effectDuration = Math.max(0, effect.endTime - effect.startTime);
        // Whole cycles that fit the window, so the pulse finishes by the window end on its own
        const rawCycles = typeof p.lifxCycles === 'number' && Number.isFinite(p.lifxCycles) && p.lifxCycles >= 1 ? Math.round(p.lifxCycles) : 0;
        const cycles = rawCycles >= 1 ? rawCycles : Math.max(1, Math.floor(effectDuration / period + 1e-6));
        const data: Array<[string, YamlValue]> = [
          ['mode', p.lifxMode && LIFX_PULSE_MODE_SET.has(p.lifxMode) ? p.lifxMode : 'strobe'],
          ['period', period],
          ['cycles', cycles]
        ];
        if (p.color) data.push(['rgb_color', rgb(p.color)]);
        if (isProtectedCue(effect) && p.brightness !== undefined) data.push(['brightness', brightness]);
        return {
          lines: this.serviceCall('lifx.effect_pulse', light.entityId, data),
          lifx: 'finite',
          runsPastWindow: cycles * period > effectDuration + 0.05
        };
      }

      if (p.lifxEffect === 'morph' || p.lifxEffect === 'flame') {
        // HA's lifx.effect_morph / effect_flame take an integer `speed` (1-25), not `period`.
        const rawSpeed = typeof p.lifxPeriod === 'number' && Number.isFinite(p.lifxPeriod) ? p.lifxPeriod : 5;
        const speed = Math.max(1, Math.min(25, Math.round(rawSpeed)));
        if (light.supportedEffects?.length && !light.supportedEffects.some(e => e.toLowerCase() === `effect_${p.lifxEffect}`)) {
          this.warnings.push(`"${light.name}" does not report effect_${p.lifxEffect}; matrix-only effects abort the script on A19 bulbs.`);
        }
        return {
          lines: this.serviceCall(`lifx.effect_${p.lifxEffect}`, light.entityId, [['speed', speed]]),
          lifx: 'continuous'
        };
      }

      const period = typeof p.lifxPeriod === 'number' && Number.isFinite(p.lifxPeriod) && p.lifxPeriod > 0 ? p.lifxPeriod : 3.0;
      // lifx.effect_colorloop accepts brightness (0-255); only sent when the cue sets one
      const loopData: Array<[string, YamlValue]> = [['period', period], ['change', 30]];
      if (p.brightness !== undefined) loopData.push(['brightness', brightness]);
      return {
        lines: this.serviceCall('lifx.effect_colorloop', light.entityId, loopData),
        lifx: 'continuous'
      };
    }

    const musicMode = p.goveeMusicMode ? stripJinja(p.goveeMusicMode) : '';
    if (musicMode && isGoveeType(light.type)) {
      if (this.drivesExcludedEntity(light.musicModeEntityId)) {
        // the select belongs to a light that is not in the show: light the strip, but never touch that entity
        return {
          lines: this.serviceCall('light.turn_on', light.entityId, [['brightness', brightness]]),
          lifx: null
        };
      }
      if (isMusicModeSelectId(light.musicModeEntityId)) {
        const turnOn = this.serviceCall('light.turn_on', light.entityId, [['brightness', brightness]]);
        const selectMode = this.serviceCall('select.select_option', light.musicModeEntityId, [['option', yamlString(musicMode)]]);
        return {
          lines: [...turnOn, ...selectMode],
          steps: [turnOn, selectMode],
          lifx: null
        };
      }
      if (light.musicModeEntityId) {
        // A mapped but unusable id never falls back to an effect name Home Assistant does not know.
        this.warnings.push(`"${light.name}": music mode entity "${light.musicModeEntityId}" is not a valid select entity ID; the music mode was skipped.`);
        return {
          lines: this.serviceCall('light.turn_on', light.entityId, [['brightness', brightness]]),
          lifx: null
        };
      }
      return {
        lines: this.serviceCall('light.turn_on', light.entityId, [
          ['effect', yamlString(musicMode)],
          ['brightness', brightness]
        ]),
        lifx: null
      };
    }

    const sceneName = stripJinja(p.nativeEffectName ?? '');
    if (!sceneName) return null;
    // A strip with a scene entity (wez, Govee cloud) runs its scenes there; its solid colours stay on the local entity.
    let sceneTarget = light.entityId;
    if (hasSceneEntity(light) && this.drivesExcludedEntity(light.sceneEntityId)) return null; // never drive a light that is not in the show
    if (hasSceneEntity(light)) {
      sceneTarget = light.sceneEntityId as string;
      const known = light.sceneEffects ?? [];
      if (known.length > 0 && !known.some(name => name.toLowerCase() === sceneName.toLowerCase())) {
        this.warnings.push(`"${light.name}": scene "${sceneName}" is not in the effect list of ${sceneTarget}; Home Assistant may reject it.`);
      }
    } else if (light.sceneEntityId) {
      this.warnings.push(`"${light.name}": scene entity "${light.sceneEntityId}" is not a valid light entity ID; the scene goes to ${light.entityId}.`);
    }
    return {
      lines: this.serviceCall('light.turn_on', sceneTarget, [
        ['effect', yamlString(sceneName)],
        ['brightness', brightness]
      ]),
      lifx: null
    };
  }

  private regularEffectLines(light: Light, effect: Effect, transition: number): string[] {
    const isSwitch = light.type === LightType.GeenioSocket;

    if (effect.type === ET.OnOff) {
      const domain = isSwitch ? 'switch' : 'light';
      const service = effect.parameters.state ? 'turn_on' : 'turn_off';
      // Only add transition for lights, not switches
      return this.serviceCall(
        `${domain}.${service}`,
        light.entityId,
        !isSwitch && transition > 0 ? [['transition', transition]] : undefined
      );
    }

    if (isSwitch) {
      // Switches cannot take color or brightness: treat any visible level as on
      const on = (effect.parameters.brightness ?? 100) > 0;
      return this.serviceCall(`switch.${on ? 'turn_on' : 'turn_off'}`, light.entityId);
    }

    const data: Array<[string, YamlValue]> = [];
    if (effect.parameters.brightness !== undefined) {
      data.push(['brightness', toHaBrightness(effect.parameters.brightness)]);
    }
    if (effect.parameters.color) {
      data.push(['rgb_color', rgb(effect.parameters.color)]);
    }
    data.push(['transition', transition]);
    return this.serviceCall('light.turn_on', light.entityId, data);
  }

  private isRateLimited(light: Light): boolean {
    return TRANSPORT_MIN_CUE_SPACING[getTransportType(light)] > 0;
  }

  private isExpandablePulse(light: Light, effect: Effect): boolean {
    return effect.type !== ET.OnOff &&
      light.type !== LightType.GeenioSocket &&
      !this.isRateLimited(light) &&
      !!effect.parameters.pulseSpeed &&
      !!effect.parameters.pulseIntensity;
  }

  private pushPulseActions(light: Light, effect: Effect, push: (time: number, lines: string[]) => void) {
    const pulseSpeed = effect.parameters.pulseSpeed!;
    const pulseIntensity = effect.parameters.pulseIntensity!;
    const effectDuration = effect.endTime - effect.startTime;

    // Calculate pulse cycle duration (seconds per pulse)
    const pulseCycleDuration = 1.0 / pulseSpeed;
    const halfCycle = round3(pulseCycleDuration * 0.5);
    const numPulses = Math.floor(effectDuration / pulseCycleDuration);
    const baseBrightness = effect.parameters.brightness || 50;
    const peakBrightness = Math.min(100, baseBrightness + (pulseIntensity * 0.5));

    for (let p = 0; p < numPulses && p < 50; p++) { // Limit to 50 pulses max
      const pulseStartTime = effect.startTime + (p * pulseCycleDuration);
      const pulseEndTime = pulseStartTime + pulseCycleDuration;

      const peak: Array<[string, YamlValue]> = [['brightness', toHaBrightness(peakBrightness)]];
      if (effect.parameters.color) peak.push(['rgb_color', rgb(effect.parameters.color)]);
      peak.push(['transition', halfCycle]);
      push(pulseStartTime, this.serviceCall('light.turn_on', light.entityId, peak));

      // Return to base
      if (pulseEndTime <= effect.endTime) {
        const base: Array<[string, YamlValue]> = [['brightness', toHaBrightness(baseBrightness)]];
        if (effect.parameters.color) base.push(['rgb_color', rgb(effect.parameters.color)]);
        base.push(['transition', halfCycle]);
        push(pulseStartTime + pulseCycleDuration * 0.5, this.serviceCall('light.turn_on', light.entityId, base));
      }
    }
  }

  /** Built-in effect themes (bulbs) and segment patterns (strips). Returns true when handled. */
  private pushThemeOrSegmentActions(
    light: Light,
    effect: Effect,
    transition: number,
    push: (time: number, lines: string[]) => void
  ): boolean {
    if (light.type === LightType.GeenioSocket || effect.type === ET.OnOff) return false;

    const { effectTheme, segmentPattern } = effect.parameters;
    const isStrip = (light.type === LightType.GoveeStrip || light.type === LightType.GoveeStripWhite) && light.hasSegments;
    const brightness = effect.parameters.brightness !== undefined ? toHaBrightness(effect.parameters.brightness) : 255;

    // Handle built-in effect themes for bulbs
    if (effectTheme && effectTheme !== EffectTheme.None && !isStrip) {
      push(effect.startTime, this.serviceCall('light.turn_on', light.entityId, [
        ['effect', yamlString(this.mapEffectThemeToHA(effectTheme))],
        ['brightness', brightness]
      ]));
      return true;
    }

    if (!segmentPattern || segmentPattern === SegmentPattern.None || !isStrip || !light.segmentCount) {
      return false;
    }

    // Built-in HA scroll/wave map to colorloop/rainbow and break palette lock. When the cue carries
    // explicit segmentColors (palette-locked strip motion), skip firmware effects and fall through:
    // PianoKeys gets a palette-safe sequence; otherwise solid colour until HA segment control exists.
    const paletteLockedMotion = (effect.parameters.segmentColors?.length ?? 0) >= 2;
    if (
      !paletteLockedMotion &&
      this.supportsEffects(light.type) &&
      this.canUseBuiltInSegmentEffect(segmentPattern)
    ) {
      push(effect.startTime, this.serviceCall('light.turn_on', light.entityId, [
        ['effect', yamlString(this.mapSegmentPatternToHA(segmentPattern))],
        ['brightness', brightness]
      ]));
      return true;
    }

    if (segmentPattern === SegmentPattern.PianoKeys && !this.isRateLimited(light)) {
      // Rapid sequence of key presses; each press is its own scheduled step
      const segmentCount = light.segmentCount || 10;
      const effectDuration = effect.endTime - effect.startTime;
      const keyPressInterval = effectDuration / segmentCount;
      const keyHoldTime = Math.min(keyPressInterval * 0.3, 0.1);
      const primaryColor = effect.parameters.color || { r: 255, g: 255, b: 255 };
      const secondaryColor = effect.parameters.segmentColors?.[1] || { r: 50, g: 50, b: 50 };
      const level = effect.parameters.brightness || 100;

      const header = ['# Piano Keys effect: segments light up like piano keys being pressed'];
      if (light.segmentDirection === 'right-to-left') {
        header.push('# Note: Strip direction is right-to-left, so segment 0 is on the right');
      }

      for (let i = 0; i < segmentCount; i++) {
        const keyPressTime = effect.startTime + i * keyPressInterval;
        if (keyPressTime >= effect.endTime) continue;

        const press = this.serviceCall('light.turn_on', light.entityId, [
          ['rgb_color', rgb(primaryColor)],
          ['brightness', toHaBrightness(level)],
          ['transition', 0.05]
        ]);
        push(keyPressTime, i === 0 ? [...header, ...press] : press);
        push(keyPressTime + keyHoldTime, this.serviceCall('light.turn_on', light.entityId, [
          ['rgb_color', rgb(secondaryColor)],
          ['brightness', toHaBrightness(level * 0.2)],
          ['transition', 0.1]
        ]));
      }
      return true;
    }

    // Segment control may require a custom integration: fall back to a solid color
    push(effect.startTime, [
      `# Segment pattern: ${oneLine(String(segmentPattern))} (using solid color - segment control may require custom integration)`,
      ...this.regularEffectLines(light, effect, transition)
    ]);
    return true;
  }
}

export const yamlGenerator = new YamlGenerator(installation.scriptPrefix);
