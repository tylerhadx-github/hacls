import type { Effect, Light } from '../types/models';
import { EffectType, GOVEE_MUSIC_MODE_PRESETS, LightType, isGoveeType, type LifxEffectName, type LifxPulseMode } from '../types/models';

export interface ParsedScript {
  alias: string;
  effects: Effect[];
  /** Lights referenced by the script that are not in `existingLights` yet. */
  lights: Light[];
  duration: number;
  metadata: {
    commandCount: number;
    lightCount: number;
    /** `script.*` entities started by this script (coordinator → per-light scripts). */
    referencedScripts?: string[];
    warnings?: string[];
  };
}

/** One script found in a YAML document. */
export interface ScriptDocument {
  alias: string;
  sequence: any[];
}

type RGB = { r: number; g: number; b: number };

interface RawCue {
  time: number;
  entityId: string;
  kind: 'on' | 'off' | 'stop';
  params: Effect['parameters'];
  type: EffectType;
  /** Fixed length for finite firmware effects (LIFX pulse). */
  fixedDuration?: number;
}

const DEFAULT_LAST_CUE_SECONDS = 2;
const MIN_EFFECT_SECONDS = 0.1;
const ENTITY_ID = /^[a-z_]+\.[a-z0-9_]+$/;

/** Target of `[0, (X - (as_timestamp(now()) - show_start_ts)) | round(3)] | max` (absolute show time). */
const ANCHORED_DELAY = /\[\s*0(?:\.0*)?\s*,\s*\(?\s*(-?\d+(?:\.\d+)?)\s*-\s*\(?\s*as_timestamp\s*\(\s*now\s*\(\s*\)\s*\)\s*-\s*show_start_ts/;

let effectCounter = 0;
const effectId = (): string => `effect_${Date.now()}_${++effectCounter}_${Math.random().toString(36).slice(2, 7)}`;

const round3 = (value: number): number => Math.round(value * 1000) / 1000;

const toNumber = (value: unknown): number | undefined => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return undefined;
};

const toRgb = (value: unknown): RGB | undefined => {
  if (!Array.isArray(value) || value.length < 3) return undefined;
  const [r, g, b] = value.map(toNumber);
  if (r === undefined || g === undefined || b === undefined) return undefined;
  const c = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
  return { r: c(r), g: c(g), b: c(b) };
};

const entityIds = (value: unknown): string[] => {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  return list
    .filter((v): v is string => typeof v === 'string')
    .map(v => v.trim())
    .filter(v => ENTITY_ID.test(v));
};

const lightIdFor = (entityId: string): string => `light_${entityId.replace(/[^a-z0-9]/g, '_')}`;

const friendlyName = (entityId: string): string =>
  entityId.split('.')[1].replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());

const inferType = (entityId: string, usedLifxService: boolean): LightType => {
  const id = entityId.toLowerCase();
  if (id.startsWith('switch.')) return LightType.GeenioSocket;
  if (usedLifxService || id.includes('lifx')) return LightType.LifxBulb;
  if (/h617[56]|strip/i.test(id) || /h61\d{2}|h70\d{2}/.test(id)) return LightType.GoveeStrip;
  // Govee cloud bulbs: GoveeBulb keeps their cloud_iot 2-second pacing
  // h6008 is a Govee bulb model number; "govee" matches common entity naming.
  if (/h6008|govee/i.test(id)) return LightType.GoveeBulb;
  return LightType.LifxBulb;
};

const normalizeDeviceKey = (value: string): string =>
  value
    .toLowerCase()
    .replace(/^[a-z_]+\./, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/_(music_mode|music|mode|light|lamp_light)$/g, '')
    .replace(/^_|_$/g, '');

/** Parse an HA delay value. Returns relative seconds, or an absolute show time for anchored templates. */
const parseDelay = (value: unknown): { relative?: number; absolute?: number } => {
  const asNumber = toNumber(value);
  if (asNumber !== undefined) return { relative: asNumber };

  if (typeof value === 'string') {
    const anchored = value.match(ANCHORED_DELAY);
    if (anchored) return { absolute: Number(anchored[1]) };
    const hms = value.trim().match(/^(\d+):(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/);
    if (hms) return { relative: Number(hms[1]) * 3600 + Number(hms[2]) * 60 + Number(hms[3]) };
    return {};
  }

  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    for (const part of ['seconds', 'milliseconds', 'minutes', 'hours']) {
      if (typeof obj[part] === 'string') {
        const anchored = (obj[part] as string).match(ANCHORED_DELAY);
        if (anchored) {
          const scale = part === 'milliseconds' ? 0.001 : part === 'minutes' ? 60 : part === 'hours' ? 3600 : 1;
          return { absolute: Number(anchored[1]) * scale };
        }
      }
    }
    const seconds =
      (toNumber(obj.hours) ?? 0) * 3600 +
      (toNumber(obj.minutes) ?? 0) * 60 +
      (toNumber(obj.seconds) ?? 0) +
      (toNumber(obj.milliseconds) ?? 0) / 1000;
    return { relative: seconds };
  }
  return {};
};

const LIFX_PULSE_MODES: LifxPulseMode[] = ['blink', 'breathe', 'ping', 'strobe', 'solid'];

const musicModeName = (effect: string): string | undefined =>
  GOVEE_MUSIC_MODE_PRESETS.find(m => m.toLowerCase() === effect.toLowerCase());

export class ScriptParser {
  /**
   * Parse an HA script `sequence` (the JSON from `/api/config/script/config/<id>` or parsed YAML)
   * into designer lights and effects.
   */
  parseHaScriptSequence(alias: string, sequence: any[], existingLights: Light[]): ParsedScript {
    const cues: RawCue[] = [];
    const referencedScripts = new Set<string>();
    const warnings = new Set<string>();
    const lifxEntities = new Set<string>();
    const musicSelects: Array<{ time: number; selectId: string; option: string }> = [];
    let commandCount = 0;

    const walk = (steps: unknown, start: number): number => {
      let time = start;
      if (!Array.isArray(steps)) return time;
      for (const step of steps) {
        if (!step || typeof step !== 'object') continue;
        const s = step as Record<string, any>;

        if ('delay' in s) {
          const delay = parseDelay(s.delay);
          if (delay.absolute !== undefined) time = Math.max(time, delay.absolute);
          else if (delay.relative !== undefined) time += Math.max(0, delay.relative);
          else warnings.add('Some templated delays could not be read; timing after them may be early.');
          continue;
        }

        if (Array.isArray(s.parallel) || (s.parallel && typeof s.parallel === 'object')) {
          const branches = Array.isArray(s.parallel) ? s.parallel : [s.parallel];
          let end = time;
          for (const branch of branches) {
            const branchSteps = branch && typeof branch === 'object' && Array.isArray(branch.sequence) ? branch.sequence : [branch];
            end = Math.max(end, walk(branchSteps, time));
          }
          time = end;
          continue;
        }

        if (Array.isArray(s.sequence)) {
          time = walk(s.sequence, time);
          continue;
        }

        if (s.repeat || s.choose || s.if) {
          warnings.add('Repeat/choose/if blocks are not imported.');
          continue;
        }

        const service: string | undefined = typeof s.action === 'string' ? s.action : typeof s.service === 'string' ? s.service : undefined;
        if (!service) continue;
        commandCount++;

        const data: Record<string, any> = { ...(s.data_template ?? {}), ...(s.data ?? {}), ...(s.service_data ?? {}) };
        const targets = [
          ...entityIds(s.target?.entity_id),
          ...entityIds(s.entity_id),
          ...entityIds(data.entity_id)
        ];

        if (service === 'script.turn_on') {
          targets.filter(id => id.startsWith('script.')).forEach(id => referencedScripts.add(id));
          continue;
        }
        if (service.startsWith('script.') && service !== 'script.reload' && service !== 'script.turn_off') {
          referencedScripts.add(service);
          continue;
        }

        if (service === 'select.select_option') {
          const option = typeof data.option === 'string' ? data.option : undefined;
          for (const selectId of targets) {
            if (option) musicSelects.push({ time, selectId, option });
          }
          continue;
        }

        for (const entityId of targets) {
          const cue = this.cueFromService(service, entityId, data, time, warnings);
          if (!cue) continue;
          if (service.startsWith('lifx.') || cue.params.lifxEffect) lifxEntities.add(entityId);
          cues.push(cue);
        }
      }
      return time;
    };

    const endOfScript = walk(sequence, 0);

    // Govee music modes arrive as select.select_option right after a light.turn_on.
    const isOnAt = (c: RawCue, t: number) => c.kind === 'on' && Math.abs(c.time - t) < 0.001;
    const musicModeEntities = new Map<string, string>();
    for (const select of musicSelects) {
      const selectKey = normalizeDeviceKey(select.selectId);
      const entityId =
        existingLights.find(l => l.musicModeEntityId === select.selectId)?.entityId ??
        [...cues].reverse().find(c => isOnAt(c, select.time) && normalizeDeviceKey(c.entityId) === selectKey)?.entityId ??
        [...cues].reverse().find(c => isOnAt(c, select.time))?.entityId;
      if (!entityId) {
        warnings.add(`Music mode select ${select.selectId} could not be matched to a light.`);
        continue;
      }
      const sameTime = [...cues].reverse().find(c => c.entityId === entityId && isOnAt(c, select.time));
      if (sameTime) {
        sameTime.params = { ...sameTime.params, goveeMusicMode: select.option, nativeEffectName: undefined };
        sameTime.type = EffectType.Color;
      } else {
        cues.push({ time: select.time, entityId, kind: 'on', type: EffectType.Color, params: { brightness: 100, goveeMusicMode: select.option } });
      }
      if (!musicModeEntities.has(entityId)) musicModeEntities.set(entityId, select.selectId);
      commandCount++;
    }

    const goveeEntities = new Set(
      cues
        .filter(c => !lifxEntities.has(c.entityId) && (c.params.goveeMusicMode || (c.params.nativeEffectName && c.type === EffectType.Color)))
        .map(c => c.entityId)
    );

    // Lights: reuse configured lights by entity ID, create the rest.
    const byEntity = new Map(existingLights.map(l => [l.entityId, l]));
    const created = new Map<string, Light>();
    const lightFor = (entityId: string): Light => {
      const existing = byEntity.get(entityId) ?? created.get(entityId);
      if (existing) return existing;
      let type = inferType(entityId, lifxEntities.has(entityId));
      if (goveeEntities.has(entityId) && !isGoveeType(type) && type !== LightType.GeenioSocket) type = LightType.GoveeBulb;
      const light: Light = {
        id: lightIdFor(entityId),
        name: friendlyName(entityId),
        entityId,
        type,
        position: { x: 0, y: 0 },
        hasSegments: type === LightType.GoveeStrip ? true : undefined,
        segmentCount: type === LightType.GoveeStrip ? 24 : undefined,
        musicModeEntityId: musicModeEntities.get(entityId)
      };
      created.set(entityId, light);
      return light;
    };

    const effects = this.cuesToEffects(cues, endOfScript, lightFor);
    const duration = effects.length > 0 ? Math.max(endOfScript, ...effects.map(e => e.endTime)) : endOfScript;

    return {
      alias,
      effects,
      lights: [...created.values()],
      duration: round3(duration),
      metadata: {
        commandCount,
        lightCount: new Set(effects.map(e => e.lightId)).size,
        referencedScripts: [...referencedScripts],
        warnings: [...warnings]
      }
    };
  }

  /** Merge per-light scripts of one show into a single designer timeline. */
  mergeParsedScripts(title: string, parts: ParsedScript[]): ParsedScript {
    const lights = new Map<string, Light>();
    const effects: Effect[] = [];
    const referenced = new Set<string>();
    const warnings = new Set<string>();
    let commandCount = 0;
    let duration = 0;
    for (const part of parts) {
      part.lights.forEach(light => {
        if (!lights.has(light.entityId)) lights.set(light.entityId, light);
      });
      effects.push(...part.effects);
      part.metadata.referencedScripts?.forEach(id => referenced.add(id));
      part.metadata.warnings?.forEach(w => warnings.add(w));
      commandCount += part.metadata.commandCount;
      duration = Math.max(duration, part.duration);
    }
    effects.sort((a, b) => a.startTime - b.startTime);
    return {
      alias: title,
      effects,
      lights: [...lights.values()],
      duration,
      metadata: {
        commandCount,
        lightCount: new Set(effects.map(e => e.lightId)).size,
        referencedScripts: [...referenced],
        warnings: [...warnings]
      }
    };
  }

  /**
   * Parse pasted or uploaded script YAML. Supports a bare script (`alias`/`sequence`), a
   * `script:` block or `<id>:` map of several scripts, `---` separated documents, HA 2024+
   * `action:` keys, block-style `rgb_color` lists and anchored `show_start_ts` delays.
   * Several scripts (coordinator + per-light) are merged into one timeline.
   */
  parseScriptYaml(yaml: string, existingLights: Light[]): ParsedScript {
    const documents = this.parseScriptDocuments(yaml);
    if (documents.length === 0) {
      throw new Error('No script with a "sequence:" was found in this YAML.');
    }
    const parts = documents.map(doc => this.parseHaScriptSequence(doc.alias, doc.sequence, existingLights));
    if (parts.length === 1) return parts[0];
    return this.mergeParsedScripts(showTitleFromAliases(documents.map(d => d.alias)), parts);
  }

  /** Find every script in a YAML text. */
  parseScriptDocuments(yaml: string): ScriptDocument[] {
    const scripts: ScriptDocument[] = [];
    for (const doc of parseYamlDocuments(yaml)) collectScripts(doc, '', scripts);
    return scripts;
  }

  private cueFromService(service: string, entityId: string, data: Record<string, any>, time: number, warnings: Set<string>): RawCue | null {
    const brightness255 = toNumber(data.brightness);
    const brightnessPct = toNumber(data.brightness_pct);
    const brightness = brightnessPct !== undefined
      ? Math.round(Math.max(0, Math.min(100, brightnessPct)))
      : brightness255 !== undefined
        ? Math.round((Math.max(0, Math.min(255, brightness255)) / 255) * 100)
        : undefined;
    const color = toRgb(data.rgb_color);
    const transition = toNumber(data.transition);

    switch (service) {
      case 'light.turn_off':
      case 'switch.turn_off':
        return { time, entityId, kind: 'off', type: EffectType.OnOff, params: { state: false } };

      case 'switch.turn_on':
        return { time, entityId, kind: 'on', type: EffectType.OnOff, params: { state: true } };

      case 'light.turn_on': {
        const effect = typeof data.effect === 'string' ? data.effect.trim() : '';
        if (effect) {
          const lower = effect.toLowerCase();
          if (lower.startsWith('effect_')) {
            const lifx = lower.slice('effect_'.length);
            if (lifx === 'colorloop' || lifx === 'pulse' || lifx === 'morph' || lifx === 'flame') {
              return { time, entityId, kind: 'on', type: EffectType.Color, params: { color, brightness: brightness ?? 100, lifxEffect: lifx as LifxEffectName } };
            }
          }
          const music = musicModeName(effect);
          const type = lower === 'rainbow' ? EffectType.Rainbow : lower === 'colorloop' ? EffectType.Colorloop : EffectType.Color;
          return {
            time,
            entityId,
            kind: 'on',
            type,
            params: music
              ? { color, brightness: brightness ?? 100, goveeMusicMode: music }
              : { color, brightness: brightness ?? 100, nativeEffectName: effect }
          };
        }
        const params: Effect['parameters'] = { state: true };
        if (brightness !== undefined) params.brightness = brightness;
        if (color) params.color = color;
        if (transition !== undefined) params.transition = round3(transition);
        return {
          time,
          entityId,
          kind: 'on',
          type: color || brightness !== undefined ? EffectType.Color : EffectType.OnOff,
          params
        };
      }

      case 'lifx.effect_stop':
        return { time, entityId, kind: 'stop', type: EffectType.OnOff, params: {} };

      case 'lifx.effect_pulse': {
        const period = toNumber(data.period) ?? 0.5;
        const cycles = toNumber(data.cycles) ?? 1;
        const mode = typeof data.mode === 'string' && LIFX_PULSE_MODES.includes(data.mode as LifxPulseMode) ? (data.mode as LifxPulseMode) : 'strobe';
        return {
          time,
          entityId,
          kind: 'on',
          type: EffectType.Color,
          params: { color, brightness: brightness ?? 100, lifxEffect: 'pulse', lifxMode: mode, lifxPeriod: period, lifxCycles: cycles },
          fixedDuration: Math.max(MIN_EFFECT_SECONDS, period * cycles)
        };
      }

      case 'lifx.effect_colorloop':
        return { time, entityId, kind: 'on', type: EffectType.Color, params: { color, brightness: brightness ?? 100, lifxEffect: 'colorloop', lifxPeriod: toNumber(data.period) ?? 3 } };

      case 'lifx.effect_morph':
      case 'lifx.effect_flame': {
        const speed = toNumber(data.speed) ?? toNumber(data.period) ?? 5;
        return {
          time,
          entityId,
          kind: 'on',
          type: EffectType.Color,
          params: {
            color,
            brightness: brightness ?? 100,
            lifxEffect: service === 'lifx.effect_morph' ? 'morph' : 'flame',
            lifxPeriod: Math.max(1, Math.min(25, Math.round(speed)))
          }
        };
      }

      default:
        if (service.startsWith('light.') || service.startsWith('switch.') || service.startsWith('lifx.')) {
          warnings.add(`Service ${service} is not imported.`);
        }
        return null;
    }
  }

  /**
   * Each cue lasts until the next cue on the same light. The start-of-show and end-of-show
   * turn-off blocks are dropped because the exporter writes its own.
   */
  private cuesToEffects(cues: RawCue[], endOfScript: number, lightFor: (entityId: string) => Light): Effect[] {
    const byEntity = new Map<string, RawCue[]>();
    for (const cue of [...cues].sort((a, b) => a.time - b.time)) {
      const list = byEntity.get(cue.entityId) ?? [];
      list.push(cue);
      byEntity.set(cue.entityId, list);
    }
    const lastOnTime = cues.filter(c => c.kind === 'on').reduce((max, c) => Math.max(max, c.time), 0);

    const effects: Effect[] = [];
    for (const [entityId, list] of byEntity) {
      const light = lightFor(entityId);
      let seenOn = false;
      for (let i = 0; i < list.length; i++) {
        const cue = list[i];
        const next = list[i + 1];
        if (cue.kind === 'stop') continue;
        if (cue.kind === 'off') {
          const leadingOff = !seenOn;
          const trailingOff = !list.slice(i + 1).some(c => c.kind === 'on') && cue.time >= lastOnTime;
          if (leadingOff || trailingOff) continue;
        } else {
          seenOn = true;
        }
        const until = next ? next.time : Math.max(endOfScript, cue.time + DEFAULT_LAST_CUE_SECONDS);
        const end = cue.fixedDuration !== undefined ? Math.min(until, cue.time + cue.fixedDuration) : until;
        const params = { ...cue.params };
        if (params.goveeMusicMode && !isGoveeType(light.type)) {
          params.nativeEffectName = params.goveeMusicMode;
          delete params.goveeMusicMode;
        }
        if (params.lifxEffect && light.type !== LightType.LifxBulb) {
          // keep the exact firmware effect name so a re-export sends the same command
          params.nativeEffectName = `effect_${params.lifxEffect}`;
          delete params.lifxEffect;
        }
        effects.push({
          id: effectId(),
          lightId: light.id,
          startTime: round3(cue.time),
          endTime: round3(Math.max(cue.time + MIN_EFFECT_SECONDS, end)),
          type: cue.type,
          parameters: params
        });
      }
    }
    return effects.sort((a, b) => a.startTime - b.startTime);
  }
}

/** "Carol of the Bells Light Show (Coordinator)" + parts → "Carol of the Bells". */
export const showTitleFromAliases = (aliases: string[]): string => {
  for (const alias of aliases) {
    const coordinator = alias.match(/^(.+?)\s+Light Show\s*\(Coordinator\)\s*$/i);
    if (coordinator) return coordinator[1].trim();
  }
  for (const alias of aliases) {
    const single = alias.match(/^(.+?)\s+Light Show\s*$/i);
    if (single) return single[1].trim();
  }
  const part = aliases.map(a => a.match(/^(.+?)\s+-\s+.+$/)?.[1]?.trim()).find(Boolean);
  return part || aliases[0] || 'Imported Show';
};

const collectScripts = (node: unknown, key: string, out: ScriptDocument[]): void => {
  if (Array.isArray(node)) {
    if (node.every(item => item && typeof item === 'object' && !Array.isArray(item) && Array.isArray((item as any).sequence))) {
      node.forEach(item => collectScripts(item, '', out));
    } else if (node.some(item => item && typeof item === 'object' && ('action' in item || 'service' in item || 'delay' in item))) {
      out.push({ alias: key || 'Imported Script', sequence: node });
    }
    return;
  }
  if (!node || typeof node !== 'object') return;
  const obj = node as Record<string, unknown>;
  if (Array.isArray(obj.sequence)) {
    out.push({ alias: typeof obj.alias === 'string' ? obj.alias : key || 'Imported Script', sequence: obj.sequence });
    return;
  }
  if (obj.trigger || obj.triggers) return; // automation
  for (const [childKey, child] of Object.entries(obj)) {
    if (child && typeof child === 'object') collectScripts(child, childKey === 'script' ? '' : childKey, out);
  }
};

// ---------------------------------------------------------------------------
// Minimal YAML reader for HA scripts: block maps and lists, flow [..] / {..}, quoted and plain
// scalars, block scalars, comments and `---` documents. Anchors and tags are not supported.
// ---------------------------------------------------------------------------

interface YamlLine {
  indent: number;
  text: string;
}

/** A quote only opens a quoted scalar at the start of a token (so "Tyler's Show" stays plain). */
const opensQuote = (text: string, i: number): boolean =>
  (text[i] === '"' || text[i] === "'") && (i === 0 || /[\s[{,:]/.test(text[i - 1]));

const stripComment = (line: string): string => {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote && line[i - 1] !== '\\') quote = null;
      continue;
    }
    if (opensQuote(line, i)) {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
};

const bracketBalance = (text: string): number => {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote && text[i - 1] !== '\\') quote = null;
      continue;
    }
    if (opensQuote(text, i)) quote = ch;
    else if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') depth--;
  }
  return depth;
};

const parseYamlDocuments = (text: string): unknown[] => {
  const docs: string[][] = [[]];
  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (/^---\s*$/.test(raw) || /^\.\.\.\s*$/.test(raw)) {
      docs.push([]);
      continue;
    }
    docs[docs.length - 1].push(raw);
  }
  return docs
    .map(lines => {
      const parsed = tokenize(lines);
      if (parsed.length === 0) return undefined;
      const reader = { lines: parsed, pos: 0 };
      return parseBlock(reader, parsed[0].indent);
    })
    .filter(doc => doc !== undefined);
};

const tokenize = (rawLines: string[]): YamlLine[] => {
  const lines: YamlLine[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    const blockScalar = /:\s*[|>][+-]?\d*\s*$/.test(stripComment(raw));
    let content = stripComment(raw).replace(/\s+$/, '');
    if (!content.trim()) continue;
    const indent = content.length - content.trimStart().length;
    if (blockScalar) {
      // Keep block scalar bodies verbatim, encoded as a JSON string so the parser sees one scalar.
      const body: string[] = [];
      let j = i + 1;
      for (; j < rawLines.length; j++) {
        const next = rawLines[j];
        if (next.trim() === '') {
          body.push('');
          continue;
        }
        const nextIndent = next.length - next.trimStart().length;
        if (nextIndent <= indent) break;
        body.push(next.trim());
      }
      const folded = /:\s*>/.test(content);
      const value = folded ? body.join(' ').trim() : body.join('\n').trim();
      content = content.replace(/[|>][+-]?\d*\s*$/, JSON.stringify(value));
      i = j - 1;
    } else {
      while (bracketBalance(content) > 0 && i + 1 < rawLines.length) {
        i++;
        content += ` ${stripComment(rawLines[i]).trim()}`;
      }
    }
    lines.push({ indent, text: content.trim() });
  }
  return lines;
};

interface Reader {
  lines: YamlLine[];
  pos: number;
}

const isListItem = (text: string): boolean => text === '-' || text.startsWith('- ');

const parseBlock = (reader: Reader, indent: number): unknown => {
  const line = reader.lines[reader.pos];
  if (!line) return null;
  return isListItem(line.text) ? parseList(reader, line.indent) : parseMap(reader, Math.max(indent, line.indent));
};

const parseList = (reader: Reader, indent: number): unknown[] => {
  const out: unknown[] = [];
  while (reader.pos < reader.lines.length) {
    const line = reader.lines[reader.pos];
    if (line.indent !== indent || !isListItem(line.text)) break;
    const rest = line.text === '-' ? '' : line.text.slice(2).trimStart();
    if (rest === '') {
      reader.pos++;
      const next = reader.lines[reader.pos];
      out.push(next && next.indent > indent ? parseBlock(reader, next.indent) : null);
      continue;
    }
    if (findMapColon(rest) >= 0 && !rest.startsWith('[') && !rest.startsWith('{')) {
      // "- key: value" starts a map whose keys sit at the column of "key".
      const column = indent + (line.text.length - rest.length);
      reader.lines[reader.pos] = { indent: column, text: rest };
      out.push(parseMap(reader, column));
      continue;
    }
    if (isListItem(rest)) {
      const column = indent + (line.text.length - rest.length);
      reader.lines[reader.pos] = { indent: column, text: rest };
      out.push(parseList(reader, column));
      continue;
    }
    reader.pos++;
    out.push(parseScalar(rest));
  }
  return out;
};

/** Index of the `:` that separates a map key from its value, or -1. */
const findMapColon = (text: string): number => {
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote && text[i - 1] !== '\\') quote = null;
      continue;
    }
    if ((ch === '"' || ch === "'") && i === 0) {
      quote = ch;
      continue;
    }
    if (ch === '{' || ch === '[') return -1;
    if (ch === ':' && (i === text.length - 1 || text[i + 1] === ' ')) return i;
  }
  return -1;
};

/** Keys that would reach Object.prototype when assigned on a plain object. */
const UNSAFE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

const parseMap = (reader: Reader, indent: number): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  while (reader.pos < reader.lines.length) {
    const line = reader.lines[reader.pos];
    if (line.indent !== indent || isListItem(line.text)) break;
    const colon = findMapColon(line.text);
    if (colon < 0) {
      reader.pos++;
      continue;
    }
    const key = String(parseScalar(line.text.slice(0, colon).trim()));
    const valueText = line.text.slice(colon + 1).trim();
    reader.pos++;
    let value: unknown = null;
    if (valueText !== '') {
      value = parseScalar(valueText);
    } else {
      const next = reader.lines[reader.pos];
      if (next && next.indent > indent) value = parseBlock(reader, next.indent);
      else if (next && next.indent === indent && isListItem(next.text)) value = parseList(reader, indent);
    }
    if (!UNSAFE_KEYS.has(key)) out[key] = value;
  }
  return out;
};

const splitFlow = (inner: string): string[] => {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      current += ch;
      if (ch === quote && inner[i - 1] !== '\\') quote = null;
      continue;
    }
    if (opensQuote(inner, i)) quote = ch;
    if (ch === '[' || ch === '{') depth++;
    if (ch === ']' || ch === '}') depth--;
    if (ch === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
};

const parseScalar = (text: string): unknown => {
  const t = text.trim();
  if (t.startsWith('{{') || t.startsWith('{%')) return t;
  if (t.startsWith('[') && t.endsWith(']')) return splitFlow(t.slice(1, -1)).map(parseScalar);
  if (t.startsWith('{') && t.endsWith('}')) {
    const obj: Record<string, unknown> = {};
    for (const part of splitFlow(t.slice(1, -1))) {
      const colon = findMapColon(part);
      if (colon < 0) continue;
      const key = String(parseScalar(part.slice(0, colon)));
      if (!UNSAFE_KEYS.has(key)) obj[key] = parseScalar(part.slice(colon + 1));
    }
    return obj;
  }
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    try {
      return JSON.parse(t);
    } catch {
      return t.slice(1, -1);
    }
  }
  if (t.startsWith("'") && t.endsWith("'") && t.length >= 2) return t.slice(1, -1).replace(/''/g, "'");
  if (t === 'true' || t === 'True') return true;
  if (t === 'false' || t === 'False') return false;
  if (t === 'null' || t === '~' || t === '') return null;
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  return t;
};
