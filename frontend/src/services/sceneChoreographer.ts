import type { Effect, LifxEffectName, Light, TimelinePoint } from '../types/models';
import { EffectType, GOVEE_MUSIC_MODE_PRESETS, LightType, SegmentPattern, TRANSPORT_MIN_CUE_SPACING, getLatencyClass, getTransportType } from '../types/models';
import { classifyLights, type LightRole } from './lightRoles';
import { EFFECT_DENSITY_MIN_HOLD } from './effectDensity';
import { beatGrid } from './songStructure';
import { isMusicModeSelectId } from './yamlGenerator';
import { NOT_A_SCENE, allowedSceneNames, isSceneCueParameters, stripSceneNames } from './stripScenes';
import {
  CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE,
  CLOUD_WINDOW_SECONDS,
  LOCKED_PLUG_MIN_SECONDS,
  SCENE_MIN_GAP_SECONDS,
  callsInWindowFrom,
  effectiveCloudEndTime,
  enforceRelayBudget,
  enforceTransportBudgets,
  maxCallsInWindow
} from './transportLimiter';

export {
  CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE,
  CLOUD_WINDOW_SECONDS,
  LOCKED_PLUG_MIN_SECONDS,
  SCENE_MIN_GAP_SECONDS,
  callsInWindowFrom,
  maxCallsInWindow
};

type RGB = { r: number; g: number; b: number };
type NewEffect = Omit<Effect, 'id'>;
type Tier = 'calm' | 'groove' | 'peak';

export interface ChoreographySection {
  startTime: number;
  endTime: number;
  sectionType: string;
  /** Sections with the same groupId sound alike and share one look. */
  groupId?: number;
}

export interface ChoreographyInput {
  lights: Light[];
  timeline: TimelinePoint[];
  sections: ChoreographySection[];
  bpm: number;
  duration: number;
  palette: RGB[];
  /**
   * Premade-first (default on): use the devices' own scenes, music modes and effects and issue one command per
   * section instead of per bar or beat. Strips run a built-in motion effect or one segment pattern per section, LIFX
   * bulbs run one colorloop per section (loud sections: a one-bar pulse, then a held colour), and Govee cloud bulbs
   * get one look per section. Plugs get one on/off command per section.
   * Pass false for the earlier per-bar and per-beat design.
   */
  premade?: boolean;
  /**
   * Palette lock: every cue uses a palette colour or white, and no device effect that brings its own colours is used
   * (no LIFX colorloop, no Govee/LIFX scenes or music modes, no firmware rainbow/colorloop). Segment Scroll/Wave/PianoKeys
   * may be attached later by `applyLockedStripMotion` with palette `segmentColors` (preview + PianoKeys export; HA scroll/wave
   * fall back to solid until segment control exists). Every section has one resting palette colour; the second palette
   * colour appears as deliberate pattern (strip step, A/B burst, strip motion accent). Motion comes from timing, travel and
   * brightness plus on-strip patterns. Always one command per light per step, so `premade` does not apply. Off keeps
   * the earlier design.
   */
  paletteLocked?: boolean;
  /**
   * Palette-locked shows only: the most cues (all lights together) the show may use. Default `lockedCueBudget(duration)`
   * (Sparse, about 1000 cues for a 2-minute song). When the designed motion needs more, it is slowed down along
   * `LOCKED_STRIDE_LADDER` until it fits.
   */
  cueBudget?: number;
  /**
   * Palette-locked shows only: the slow local lights (LIFX) all show the same look at the same time (no chase, no stagger).
   * Set when Pulse Lock is on: it groups their pulses into one call per pulse, which needs identical lamps.
   */
  slowUnison?: boolean;
  /** 1, 2 or 3 (default 1): rotates which palette colour leads and which light leads. The same value gives the same show. */
  variation?: number;
  /**
   * Palette-locked shows only: device scene names (case-insensitive) a strip may run, one scene per section. A scene
   * is used only on a strip whose own scene list contains it; empty (the default) means no scene is ever used.
   */
  sceneAllowlist?: readonly string[];
}

/** A palette with this many colours or more is multicolour on purpose (Rainbow); it is not palette-locked. */
export const MULTICOLOR_MIN_COLORS = 4;
export const isMulticolorPalette = (palette: ReadonlyArray<unknown>): boolean => palette.length >= MULTICOLOR_MIN_COLORS;
/** True when a planned show of this palette should be palette-locked unless the user allows device effects. */
export const shouldLockPalette = (palette: ReadonlyArray<unknown>, allowDeviceEffects: boolean): boolean =>
  !allowDeviceEffects && !isMulticolorPalette(palette);

const WHITE: RGB = { r: 255, g: 255, b: 255 };
const DEFAULT_PALETTE: RGB[] = [
  { r: 255, g: 0, b: 0 },
  { r: 0, g: 200, b: 0 },
  { r: 255, g: 255, b: 255 },
  { r: 255, g: 180, b: 40 }
];
const BEATS_PER_BAR = 4;
/** A LIFX pulse accent lasts at least this long: the sparse minimum hold, so the colour hold after it is never thinned away. */
const ACCENT_MIN_SECONDS = EFFECT_DENSITY_MIN_HOLD.sparse;
/** The longest a LIFX pulse may last, at the start of a loud section: max(1 s, one bar). A colour hold follows it. */
export const lifxAccentSeconds = (beatSeconds: number): number => Math.max(ACCENT_MIN_SECONDS, BEATS_PER_BAR * beatSeconds);

const mean = (values: number[]): number => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);

/** Scene names to prefer per energy tier, matched case-insensitively against what the light reports. */
const SCENE_PREFERENCE: Record<Tier, string[]> = {
  calm: ['candlelight', 'breathe', 'sunset'],
  groove: ['twinkle', 'snowflake', 'crossing'],
  peak: ['energetic', 'crossing', 'twinkle', 'snowflake']
};

/** A firmware scene the light reports for this tier, or undefined when it reports none. Only real device names are used. */
function pickScene(light: Light, tier: Tier, rotation: number): string | undefined {
  const reported = (light.supportedEffects ?? []).filter(name => !NOT_A_SCENE.test(name));
  if (reported.length === 0) return undefined;
  const byLower = new Map(reported.map(name => [name.toLowerCase(), name]));
  const preferred = SCENE_PREFERENCE[tier].map(name => byLower.get(name)).filter((name): name is string => !!name);
  const pool = preferred.length > 0 ? preferred : reported;
  return pool[rotation % pool.length];
}

/** Built-in motion effects for Govee strips per energy tier, matched case-insensitively against what the strip reports. */
const STRIP_EFFECT_PREFERENCE: Record<Tier, string[]> = {
  calm: ['breathe', 'candlelight', 'sunset', 'romantic'],
  groove: ['crossing', 'twinkle', 'dating'],
  peak: ['energetic', 'snowflake', 'crossing']
};

/**
 * A built-in motion effect for a strip in this tier, or undefined (the strip then falls back to a segment pattern
 * when it has segments, or a solid theme colour when it does not).
 * Uses the strip's scene list (`stripSceneNames`): the scene entity's effect list when it has one, else the list from
 * Home Assistant discovery; only a local-LAN strip whose entity id matches h6175 or h6176 and has no discovered list
 * falls back to the `govee_light_local` list. A strip that reports none of the tier's effects gets undefined.
 */
function pickStripEffect(light: Light, tier: Tier, rotation: number): string | undefined {
  const reported = stripSceneNames(light);
  const byLower = new Map(reported.map(name => [name.toLowerCase(), name]));
  const pool = STRIP_EFFECT_PREFERENCE[tier].map(name => byLower.get(name)).filter((name): name is string => !!name);
  return pool.length > 0 ? pool[rotation % pool.length] : undefined;
}

const MUSIC_MODE_PREFERENCE = ['energic', 'rhythm', 'hopping', 'spectrum', 'rolling'];

/**
 * A Govee music mode for a strip, only when the light is mapped to a music-mode select (musicModeEntityId).
 * Without that mapping the strip would get a light effect name that Home Assistant does not know.
 */
function pickMusicMode(light: Light, rotation: number): string | undefined {
  if (!isMusicModeSelectId(light.musicModeEntityId)) return undefined;
  const available = light.supportedMusicModes && light.supportedMusicModes.length > 0 ? light.supportedMusicModes : GOVEE_MUSIC_MODE_PRESETS;
  const byLower = new Map(available.map(name => [name.toLowerCase(), name]));
  const preferred = MUSIC_MODE_PREFERENCE.map(name => byLower.get(name)).filter((name): name is string => !!name);
  const pool = preferred.length > 0 ? preferred : available;
  return pool[rotation % pool.length];
}

const tierOf = (energy: number): Tier => (energy < 0.45 ? 'calm' : energy < 0.8 ? 'groove' : 'peak');

/**
 * The LIFX firmware effect to run for a section: pulse for loud parts, colorloop otherwise, limited to what the
 * bulb reports (`effect_colorloop` / `effect_pulse`). A bulb that reports none of them, or no effect list at all,
 * gets undefined and the cue becomes a plain colour cue. Only effect names the bulb reports are ever sent.
 */
function pickLifxEffect(light: Light, tier: Tier): LifxEffectName | undefined {
  const order: LifxEffectName[] = tier === 'peak' ? ['pulse', 'colorloop'] : ['colorloop', 'pulse'];
  const reported = (light.supportedEffects ?? []).map(name => name.toLowerCase().replace(/^effect_/, ''));
  return order.find(name => reported.includes(name));
}

/**
 * Build a show from the song structure and the scene: quiet sections breathe, medium sections chase across
 * the house, loud sections hit every zone together. Cues change on beats and bars, not on every analysis frame,
 * so a song needs hundreds of Home Assistant commands, not tens of thousands.
 */
export function choreograph(input: ChoreographyInput): NewEffect[] {
  const { timeline, sections, bpm, duration } = input;
  const palette = normalizePalette(input.palette);
  const shift = variationShift(input.variation);
  if (input.paletteLocked) return choreographLocked(input, palette, shift);
  const roles = classifyLights(input.lights);
  const byCapability = (capability: LightRole['capability']) =>
    roles.filter(r => r.capability === capability).sort((a, b) => a.order - b.order);
  const strips = byCapability('strip');
  const whiteStrips = byCapability('white_strip');
  const colorLights = byCapability('color');
  const plugs = byCapability('on_off');
  // Cloud bulbs (`cloud_iot`) always stay at section level (never per-beat) regardless of `premade` so they stay
  // inside the 10 calls/min/device Govee cloud limit; LIFX bulbs use section-level premade effects when premade is on.
  const premade = input.premade !== false;
  const cloudBulbs = colorLights.filter(r => getTransportType(r.light) === 'cloud_iot');
  const lifxBulbs = premade
    ? colorLights.filter(r => r.light.type === LightType.LifxBulb && getTransportType(r.light) !== 'cloud_iot')
    : [];
  const sectionLookIds = new Set([...lifxBulbs, ...cloudBulbs].map(r => r.light.id));
  const bulbs = colorLights.filter(r => !sectionLookIds.has(r.light.id));
  if (roles.length === 0 || timeline.length === 0) return [];

  const beats = beatGrid(timeline, bpm, duration);
  const beatLen = 60 / (bpm > 0 ? bpm : 120);
  const out: NewEffect[] = [];

  const sectionEnergy = sections.map(s => mean(timeline.filter(p => p.time >= s.startTime && p.time < s.endTime).map(p => p.volume)));
  const maxEnergy = Math.max(1, ...sectionEnergy);
  const tiers = sectionEnergy.map(e => tierOf(e / maxEnergy));

  const color = (light: Light, start: number, end: number, rgb: RGB, brightness: number, transition?: number) =>
    out.push({
      lightId: light.id,
      startTime: start,
      endTime: Math.max(end, start + 0.1),
      type: EffectType.Color,
      parameters: { color: rgb, brightness, ...(transition ? { transition } : {}) }
    });
  const stripLook = (role: LightRole, start: number, end: number, a: RGB, b: RGB, pattern: SegmentPattern, speed: number, brightness: number) => {
    const parameters: Effect['parameters'] = { color: a, brightness };
    if (role.light.hasSegments) {
      parameters.segmentPattern = pattern;
      parameters.segmentSpeed = speed;
      parameters.segmentColors = [a, b];
    }
    out.push({ lightId: role.light.id, startTime: start, endTime: Math.max(end, start + 0.1), type: EffectType.Color, parameters });
  };
  const power = (light: Light, start: number, end: number, on: boolean) =>
    out.push({ lightId: light.id, startTime: start, endTime: Math.max(end, start + 0.1), type: EffectType.OnOff, parameters: { state: on } });

  // build-up into a peak: ramp every bulb over the last bar (per section, never copied from a template)
  const addBuildUp = (section: ChoreographySection, sectionBeats: number[], nextIsPeak: boolean, accent: RGB) => {
    if (!nextIsPeak || sectionBeats.length < BEATS_PER_BAR) return;
    const lastBar = sectionBeats.slice(-BEATS_PER_BAR);
    lastBar.forEach((start, k) => {
      const end = lastBar[k + 1] ?? section.endTime;
      bulbs.forEach(role => color(role.light, start, end, accent, 40 + k * 20));
    });
  };

  let sceneRotation = 0;
  // A section that sounds like an earlier one (same groupId) replays that section's look instead of being designed
  // again, so a repeated chorus looks identical every time and is built once.
  const templates = new Map<number, { start: number; length: number; effects: NewEffect[] }>();
  sections.forEach((section, index) => {
    const tier = tiers[index];
    const groupKey = section.groupId ?? -(index + 1);
    const base = palette[((groupKey < 0 ? index : groupKey) + shift) % palette.length];
    const accent = palette[((groupKey < 0 ? index : groupKey) + shift + 1) % palette.length];
    const sectionBeats = beats.filter(t => t >= section.startTime && t < section.endTime);
    if (sectionBeats.length === 0) return;
    const nextIsPeak = tiers[index + 1] === 'peak' && tier !== 'peak';

    const template = templates.get(groupKey);
    if (template) {
      const sectionStart = sectionBeats[0];
      const sectionEnd = Math.max(section.endTime, sectionStart + 0.1);
      const offset = sectionStart - template.start;
      // Same loop rounding and hold-to-end rule as buildLocked so tiny tail loops do not steal budget.
      const loops = Math.max(1, Math.floor((sectionEnd - sectionStart) / template.length + 0.5));
      for (let loop = 0; loop < loops; loop++) {
        const shiftBy = offset + loop * template.length;
        for (const effect of template.effects) {
          const start = effect.startTime + shiftBy;
          if (start >= sectionEnd) continue;
          const holdsToEnd = loops === 1 && effect.endTime >= template.start + template.length - 1e-6;
          out.push({
            ...effect,
            startTime: start,
            endTime: holdsToEnd ? sectionEnd : Math.min(effect.endTime + shiftBy, sectionEnd)
          });
        }
      }
      addBuildUp(section, sectionBeats, nextIsPeak, accent);
      return;
    }
    const firstEffect = out.length;
    const sectionStart = sectionBeats[0];

    // strips: one look per bar (calm: one per two bars), pattern and speed follow the energy
    const stripPatterns: Record<Tier, SegmentPattern[]> = {
      calm: [SegmentPattern.Scroll],
      groove: [SegmentPattern.Scroll, SegmentPattern.Wave],
      peak: [SegmentPattern.PianoKeys, SegmentPattern.Wave, SegmentPattern.EveryOther]
    };
    // premade: only patterns the strip runs as a single built-in effect (piano keys and every-other are call-heavy)
    const premadeStripPatterns: Record<Tier, SegmentPattern[]> = {
      calm: [SegmentPattern.Scroll],
      groove: [SegmentPattern.Scroll, SegmentPattern.Wave],
      peak: [SegmentPattern.Wave]
    };
    // premade: one segment pattern per section (a single command) instead of one per bar
    const stripStep = premade ? sectionBeats.length : (tier === 'calm' ? BEATS_PER_BAR * 2 : BEATS_PER_BAR);

    // loud sections: let a strip with built-in motion effects run one for the whole section (a single command,
    // no drift). Strips without a matching effect fall through to the segment patterns below.
    // A strip mapped to a music-mode entity runs that mode (it listens and reacts on its own); otherwise an effect.
    // Premade: such a strip also runs one for quiet and medium sections.
    const sceneStrips = strips.filter(role =>
      tier === 'peak'
        ? pickMusicMode(role.light, sceneRotation) !== undefined || pickStripEffect(role.light, tier, sceneRotation) !== undefined
        : premade && pickStripEffect(role.light, tier, sceneRotation) !== undefined
    );
    sceneStrips.forEach((role, i) => {
      const musicMode = tier === 'peak' ? pickMusicMode(role.light, sceneRotation + i) : undefined;
      const scene = musicMode ? undefined : pickStripEffect(role.light, tier, sceneRotation + i);
      out.push({
        lightId: role.light.id,
        startTime: sectionBeats[0],
        endTime: Math.max(section.endTime, sectionBeats[0] + 0.1),
        type: EffectType.Color,
        parameters: musicMode
          ? { color: base, brightness: 100, goveeMusicMode: musicMode }
          : { color: base, brightness: 100, nativeEffectName: scene }
      });
    });
    if (sceneStrips.length > 0) sceneRotation++;
    const sceneStripIds = new Set(sceneStrips.map(role => role.light.id));

    for (let b = 0; b < sectionBeats.length; b += stripStep) {
      const start = sectionBeats[b];
      const end = sectionBeats[b + stripStep] ?? section.endTime;
      const bar = premade ? index : Math.floor(b / BEATS_PER_BAR);
      const patterns = premade ? premadeStripPatterns[tier] : stripPatterns[tier];
      const pattern = patterns[bar % patterns.length];
      const speed = tier === 'calm' ? 2 : tier === 'groove' ? 5 : 8;
      const brightness = tier === 'calm' ? 55 : tier === 'groove' ? 80 : 100;
      strips.forEach((role, i) => {
        if (sceneStripIds.has(role.light.id)) return;
        // neighbouring strips run opposite colours so the roofline and the ground answer each other
        const [a, c] = (i + bar) % 2 === 0 ? [base, accent] : [accent, base];
        stripLook(role, start, end, a, tier === 'peak' ? WHITE : c, pattern, speed, brightness);
      });
      whiteStrips.forEach(role => color(role.light, start, end, WHITE, tier === 'calm' ? 40 : 70));
    }

    // bulbs: calm = slow breathing between two colours, groove = chase left to right, peak = flash and alternate
    if (tier === 'calm') {
      for (let b = 0; b < sectionBeats.length; b += BEATS_PER_BAR) {
        const start = sectionBeats[b];
        const end = sectionBeats[b + BEATS_PER_BAR] ?? section.endTime;
        const rgb = Math.floor(b / BEATS_PER_BAR) % 2 === 0 ? base : accent;
        bulbs.forEach(role => color(role.light, start, end, rgb, 45, Math.min(2, beatLenSeconds(start, end))));
      }
    } else if (tier === 'groove') {
      sectionBeats.forEach((start, k) => {
        const end = sectionBeats[k + 1] ?? start + beatLen;
        const lead = bulbs[k % Math.max(1, bulbs.length)];
        if (lead) color(lead.light, start, end, k % 2 === 0 ? base : accent, 90);
      });
    } else {
      sectionBeats.forEach((start, k) => {
        const end = sectionBeats[k + 1] ?? start + beatLen;
        const downbeat = k % BEATS_PER_BAR === 0;
        bulbs.forEach((role, i) => color(role.light, start, end, downbeat ? WHITE : (k + i) % 2 === 0 ? base : accent, 100));
      });
    }

    // premade bulbs: one look per section, never per beat or bar
    const sectionEnd = Math.max(section.endTime, sectionStart + 0.1);
    const sectionBrightness = tier === 'calm' ? 45 : tier === 'groove' ? 80 : 100;
    // A pulse is an accent over the first bar, then the colour holds: a section-long pulse flashes non-stop.
    // The accent lasts at least ACCENT_MIN_SECONDS (the sparse density minimum hold for a local light), so thinning
    // never drops the hold cue that follows it. The hold starts on the first beat at or after that point.
    const accentTarget = sectionStart + Math.max(ACCENT_MIN_SECONDS, BEATS_PER_BAR * beatLen);
    const holdStart = sectionBeats.find(t => t >= accentTarget - 1e-6) ?? accentTarget;
    // A section shorter than the accent plus two beats gets a plain colour cue: a pulse there would run the whole section.
    const pulseFits = sectionEnd - holdStart >= beatLen * 2;
    lifxBulbs.forEach((role, i) => {
      const rgb = i % 2 === 0 ? base : accent;
      const lifxEffect = pickLifxEffect(role.light, tier);
      if (!lifxEffect || (lifxEffect === 'pulse' && !pulseFits)) {
        color(role.light, sectionStart, sectionEnd, rgb, sectionBrightness);
        return;
      }
      const effectEnd = lifxEffect === 'pulse' ? holdStart : sectionEnd;
      if (effectEnd < sectionEnd) color(role.light, effectEnd, sectionEnd, rgb, sectionBrightness);
      out.push({
        lightId: role.light.id,
        startTime: sectionStart,
        endTime: effectEnd,
        type: EffectType.Color,
        parameters: {
          color: rgb,
          brightness: sectionBrightness,
          lifxEffect,
          ...(lifxEffect === 'pulse'
            ? { lifxPeriod: Math.max(0.5, beatLen), lifxMode: 'breathe' as const }
            : { lifxPeriod: tier === 'calm' ? 10 : 5 })
        }
      });
    });
    cloudBulbs.forEach((role, i) => {
      const scene = premade ? pickScene(role.light, tier, sceneRotation + i) : undefined;
      if (scene) {
        out.push({
          lightId: role.light.id,
          startTime: sectionStart,
          endTime: sectionEnd,
          type: EffectType.Color,
          parameters: { color: base, brightness: sectionBrightness, nativeEffectName: scene }
        });
      } else {
        color(role.light, sectionStart, sectionEnd, i % 2 === 0 ? base : accent, sectionBrightness);
      }
    });

    // plugs (trees, bushes): calm = on for a bar, off for a bar; groove = alternate in pairs; peak = pulse together
    // Premade: plugs change only at section boundaries, one command per plug per section. The cue runs to the section
    // end, so the state never stretches into the next section; neighbouring plugs and sections alternate.
    if (premade) {
      plugs.forEach((role, i) => power(role.light, sectionStart, sectionEnd, (i + index) % 2 === 0));
    } else plugs.forEach((role, i) => {
      // Plugs are relays: pace toggles at least LOCKED_PLUG_MIN_SECONDS (6 s) apart so they stay inside the relay budget.
      const minPlugBeats = Math.max(BEATS_PER_BAR, Math.ceil(LOCKED_PLUG_MIN_SECONDS / beatLen - 1e-6));
      const step = Math.max(minPlugBeats, BEATS_PER_BAR * (tier === 'peak' ? 1 : tier === 'groove' ? 2 : 4));
      for (let b = 0; b < sectionBeats.length; b += step) {
        const start = sectionBeats[b];
        const end = sectionBeats[b + step] ?? section.endTime;
        power(role.light, start, end, ((b / step) + i) % 2 === 0);
      }
    });

    templates.set(groupKey, { start: sectionStart, length: Math.max(0.5, section.endTime - sectionStart), effects: out.slice(firstEffect) });
    addBuildUp(section, sectionBeats, nextIsPeak, accent);
  });

  // Enforce the sliding 60 s cloud cap (<= 10 calls/min/device, including cloud strip scenes/music modes)
  // and relay budget (<= 1 toggle per 6 s per plug) on the non-locked path as well as the locked path.
  return enforceTransportBudgets(out, input.lights, duration);
}

const beatLenSeconds = (start: number, end: number): number => Math.max(0.1, end - start);

/** Two colours or more are used as given, one colour gets white as its partner, none falls back to the default palette. */
function normalizePalette(palette: RGB[]): RGB[] {
  if (palette.length >= 2) return palette;
  return palette.length === 1 ? [palette[0], WHITE] : DEFAULT_PALETTE;
}

/** Variation 1 (default) adds nothing, 2 and 3 rotate the palette; anything unusable is variation 1. */
function variationShift(variation: number | undefined): number {
  const v = Math.round(variation ?? 1);
  return Number.isFinite(v) && v >= 1 ? Math.min(v, 3) - 1 : 0;
}

// ---------------------------------------------------------------------------------------------------------------------
// Palette-locked motion: constants and budgets
//
// Motion comes from timing, travel and brightness. Colour stays in the palette: every section group has ONE resting
// colour; the second palette colour appears only as a deliberate pattern (a strip step on the bar, an A/B burst) and
// white only as the opening accent of a loud section.
// ---------------------------------------------------------------------------------------------------------------------

/** Brightness (0-100) of the looks, per tier. A lit step and its dim step differ by at least 15 points: the exporter drops smaller ones. */
const LOOK = {
  calm: { hold: 45, stripHigh: 55, stripLow: 35, slowHigh: 60, slowLow: 30 },
  groove: { strip: 80, lit: 95, dim: 35, slowLit: 85, slowDim: 40, cloud: 70 },
  peak: { lit: 100, dim: 35, cloud: 100 }
} as const;
/** Fast lights ramp up in two steps over the last bar before a peak (a build-up), slower lights and cloud lights get one step. */
const LOCKED_RAMP_STEPS: ReadonlyArray<number> = [60, 100];
const LOCKED_RAMP_BRIGHTNESS = 85;
/** A flash or ramp lasts at least the slowest transport's cue spacing (cloud lights), so the cue after it is never deferred. */
const LOCKED_MIN_FLASH_SECONDS = TRANSPORT_MIN_CUE_SPACING.cloud_iot;

/** Density control for the locked path: it scales the cue budget (the old "minimum hold" no longer thins a locked show). */
export type LockedDensity = 'sparse' | 'normal' | 'dense';
/**
 * Cue budget per second of song, for every light together, at the default density (Sparse). A 2-minute song gets
 * about 1000 cues (`8.5 * 120 = 1020`); a 133 s song 1136; a 4-minute song about 2000. A budget is a ceiling, not a target:
 * the motion is designed first and the ladder slows it down only when it would exceed the budget.
 */
export const LOCKED_BUDGET_PER_SECOND = 8.5;
/** Multiplier on the budget per density: Sparse is the default (about 1000 cues for a 2-minute song). */
export const LOCKED_DENSITY_SCALE: Record<LockedDensity, number> = { sparse: 1, normal: 1.5, dense: 2 };
/** Opt-in higher ceiling multiplier when Pulse Lock is enabled (about 1.5x the locked budget). */
export const PULSE_HIGH_CEILING_MULTIPLIER = 1.5;
/** Legacy 285-cue cap (kept exported for reference only; Pulse Lock now shares `lockedCueBudget`). */
export const LEGACY_LOCKED_CUE_BUDGET = 285;
/** Local slow lights (LIFX: a call blocks about 360 ms in a single script) never change closer together than this. */
export const LOCKED_SLOW_MIN_SPACING = 1.5;
/** A cloud light gets section-level cues only: the opening flash, one hold and one build-up ramp, never more than this per section. */
export const LOCKED_CLOUD_CUES_PER_SECTION = 4;
/** A fast local light never holds a cue shorter than this (seconds); a step that would be shorter is skipped. */
export const LOCKED_FAST_MIN_SECONDS = 0.3;
/** Slow-down factors tried in order (stride 1 is the designed motion) until the show fits its cue budget. */
export const LOCKED_STRIDE_LADDER: ReadonlyArray<number> = [1, 2, 3, 4, 6, 8];
/** A loud section runs in phrases of 6 bars: 4 burst bars (colour A, B, A, B), then a 2-bar dark rest (a third of the bars). */
const PEAK_BURST_UNITS = 4;
const PEAK_PHRASE_UNITS = 6;

/** The cue budget (every light together) for a palette-locked show of this length. */
export const lockedCueBudget = (duration: number, density: LockedDensity = 'sparse'): number =>
  Math.round(LOCKED_BUDGET_PER_SECOND * Math.max(1, duration) * (LOCKED_DENSITY_SCALE[density] ?? 1));

/** What the locked path may spend, per transport, for this rig and song. Printed by `check:choreography`. */
export interface LockedBudgets {
  /** Cues of the whole show (the number the ladder keeps the show under). */
  total: number;
  /** Cues per second of song, all lights together. */
  perSecond: number;
  /** Most cues one local slow (LIFX) light may get: one per `LOCKED_SLOW_MIN_SPACING`. */
  slowPerLight: number;
  /** Most cues one cloud light may get: `LOCKED_CLOUD_CUES_PER_SECTION` per section and never closer than the cloud spacing. */
  cloudPerLight: number;
  /** Most toggles one plug may get: one per `LOCKED_PLUG_MIN_SECONDS`. */
  relayPerPlug: number;
}

export function lockedBudgets(duration: number, sectionCount: number, density: LockedDensity = 'sparse'): LockedBudgets {
  const total = lockedCueBudget(duration, density);
  return {
    total,
    perSecond: total / Math.max(1, duration),
    slowPerLight: Math.floor(duration / LOCKED_SLOW_MIN_SPACING),
    cloudPerLight: Math.min(
      sectionCount * LOCKED_CLOUD_CUES_PER_SECTION,
      Math.max(1, Math.floor((duration / 60) * CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE))
    ),
    relayPerPlug: Math.floor(duration / LOCKED_PLUG_MIN_SECONDS)
  };
}

type Kind = 'fast' | 'slow' | 'cloud';
/** How a colour light is driven: `fast` (Govee LAN, can blink on beats), `slow` (LIFX, 1.5 s apart) or `cloud` (section level). */
const kindOf = (light: Light): Kind =>
  getTransportType(light) === 'cloud_iot' ? 'cloud' : getLatencyClass(light) === 'fast' ? 'fast' : 'slow';

/** A scene needs a section at least this long (a scene is one command held for the whole section). */
export const SCENE_MIN_SECTION_SECONDS = 8;


/**
 * One palette index per section group, so a whole section is one colour. Rules, all deterministic:
 * - the same group (same label) always gets the same colour, so a repeated chorus matches the first;
 * - groups are handled in order of first appearance and start from their usual rotation (group id plus the variation
 *   shift); a group whose start colour is already worn by a neighbouring group (a group that sits next to it
 *   anywhere in the song) takes the next palette colour instead. When every colour clashes (an odd cycle of groups
 *   with a two-colour palette) the colour with the fewest clashes wins.
 */
function assignGroupColors(sections: ChoreographySection[], paletteSize: number, shift: number): Map<number, number> {
  const keyOf = (section: ChoreographySection, index: number) => section.groupId ?? -(index + 1);
  const firstIndex = new Map<number, number>();
  const neighbours = new Map<number, number[]>();
  const order: number[] = [];
  sections.forEach((section, index) => {
    const key = keyOf(section, index);
    if (!firstIndex.has(key)) {
      firstIndex.set(key, index);
      neighbours.set(key, []);
      order.push(key);
    }
    const previous = index > 0 ? keyOf(sections[index - 1], index - 1) : undefined;
    if (previous !== undefined && previous !== key) {
      neighbours.get(key)!.push(previous);
      neighbours.get(previous)!.push(key);
    }
  });
  const colors = new Map<number, number>();
  for (const key of order) {
    const preferred = ((key < 0 ? firstIndex.get(key)! : key) + shift) % paletteSize;
    let best = preferred;
    let fewest = Infinity;
    for (let c = 0; c < paletteSize; c++) {
      const candidate = (preferred + c) % paletteSize;
      const clashes = neighbours.get(key)!.filter(other => colors.get(other) === candidate).length;
      if (clashes < fewest) {
        best = candidate;
        fewest = clashes;
      }
    }
    colors.set(key, best);
  }
  return colors;
}

/**
 * Palette-locked show: alive in the theme's colours only. Every section group (same label, same look) has ONE resting
 * colour; motion comes from timing, travel and brightness, tiered by the energy of the section:
 * - calm: slow breathing (a brightness wave that travels across the lights, one change every 2 or more bars), one slow
 *   colour fade per strip toward the palette's second colour, section-level cloud lights, only the lead plug on;
 * - medium (groove): strips step between the two palette colours on every bar with a staggered ripple (strip i trails
 *   strip 0 by i beats); bulbs blink on the beat in the section's colour as a left-to-right chase of the SAME colour (each
 *   lights for a beat, then dims); slow local lights (LIFX) do the same chase no faster than every 1.5 s; plugs toggle in
 *   pairs every few bars;
 * - loud (peak): a white accent on the section's first bar, then bursts: on every downbeat all fast lights flash in the
 *   bar's colour (palette colour A, B, A, B per bar) and dim in a chase that runs one way, then the other; bars 5 and 6 of every 6-bar phrase are
 *   a dark rest so the bursts read as bursts. The first bar after a peak is dark (the drop), and the last bar before a
 *   peak builds in brightness (the colour never changes);
 * - cloud lights (and plugs) never blink: section-level cues, at least 2 s apart (plugs 6 s).
 * Neighbouring groups get different resting colours where the palette allows, and variation 1/2/3 changes the colour order
 * (2), the chase direction (2: bursts start right to left; 3: the whole house runs right to left). A repeated group replays
 * the first one's look. Nothing is random. The motion is slowed down in whole steps (`LOCKED_STRIDE_LADDER`) until the
 * cues fit the budget (`input.cueBudget`, default `lockedCueBudget(duration)`).
 */
function choreographLocked(input: ChoreographyInput, palette: RGB[], shift: number): NewEffect[] {
  const budget = input.cueBudget ?? lockedCueBudget(input.duration);
  let effects: NewEffect[] = [];
  for (const stride of LOCKED_STRIDE_LADDER) {
    effects = buildLocked(input, palette, shift, stride).effects;
    if (effects.length <= budget) break;
  }
  return effects;
}

interface ReplayTemplate { start: number; length: number; effects: NewEffect[] }

function buildLocked(
  input: ChoreographyInput,
  palette: RGB[],
  shift: number,
  stride: number
): { effects: NewEffect[] } {
  const { timeline, sections, bpm, duration } = input;
  const roles = classifyLights(input.lights);
  if (roles.length === 0 || timeline.length === 0) return { effects: [] };
  const sortOrder = (list: LightRole[]) => {
    const sorted = [...list].sort((a, b) => a.order - b.order);
    return shift === 2 ? sorted.reverse() : sorted;
  };
  const ofCapability = (...capabilities: Array<LightRole['capability']>) => sortOrder(roles.filter(r => capabilities.includes(r.capability)));
  const strips = ofCapability('strip');
  const whiteStrips = ofCapability('white_strip');
  const bulbs = ofCapability('color');
  const plugs = ofCapability('on_off');
  const colourRoles = sortOrder([...strips, ...bulbs]);
  const stripIds = new Set(strips.map(role => role.light.id));
  const colorLightIds = new Set(colourRoles.map(role => role.light.id));
  const kindById = new Map(colourRoles.map(role => [role.light.id, kindOf(role.light)] as const));
  const isWhiteRgb = (rgb: RGB | undefined) => !!rgb && rgb.r === WHITE.r && rgb.g === WHITE.g && rgb.b === WHITE.b;
  const ofKind = (list: LightRole[], kind: Kind) => list.filter(role => kindById.get(role.light.id) === kind);
  // Scenes a strip may run: its own scene list limited to the user's allowlist. Nothing allowed means no scene cue at all.
  const sceneAllowlist = input.sceneAllowlist ?? [];
  const scenePools = strips.map(role => allowedSceneNames(stripSceneNames(role.light), sceneAllowlist));
  const anyScene = scenePools.some(pool => pool.length > 0);

  const beats = beatGrid(timeline, bpm, duration);
  const beatLen = 60 / (bpm > 0 ? bpm : 120);
  const bar = BEATS_PER_BAR * beatLen;
  const flashSeconds = Math.max(bar, LOCKED_MIN_FLASH_SECONDS);
  // beats a slow local light (LIFX) holds each look: at least LOCKED_SLOW_MIN_SPACING seconds
  const slowBeats = Math.max(1, Math.ceil(LOCKED_SLOW_MIN_SPACING / beatLen - 1e-6));
  const slowUnitBars = Math.ceil(slowBeats / BEATS_PER_BAR);
  // Pulse Lock animates the slow lights itself (one lifx.effect_pulse call per pulse, grouped across lamps), so under it they hold one look per section
  const slowUnison = input.slowUnison === true;
  const out: NewEffect[] = [];

  const sectionEnergy = sections.map(s => mean(timeline.filter(p => p.time >= s.startTime && p.time < s.endTime).map(p => p.volume)));
  const maxEnergy = Math.max(1, ...sectionEnergy);
  const tiers = sectionEnergy.map(e => tierOf(e / maxEnergy));
  const groupColors = assignGroupColors(sections, palette.length, shift);

  const color = (light: Light, start: number, end: number, rgb: RGB, brightness: number, transition?: number) =>
    out.push({
      lightId: light.id,
      startTime: start,
      endTime: Math.max(end, start + 0.1),
      type: EffectType.Color,
      parameters: { color: rgb, brightness, ...(transition !== undefined ? { transition: Math.round(Math.min(transition, Math.max(0.1, end - start)) * 1000) / 1000 } : {}) }
    });
  const power = (light: Light, start: number, end: number, on: boolean) =>
    out.push({ lightId: light.id, startTime: start, endTime: Math.max(end, start + 0.1), type: EffectType.OnOff, parameters: { state: on } });

  // Scene cues per strip: never closer than SCENE_MIN_GAP_SECONDS (a scene cue is a cloud call).
  const lastSceneStart = new Map<string, number>();
  const sceneGapOk = (lightId: string, start: number) => {
    const previous = lastSceneStart.get(lightId);
    return previous === undefined || start - previous >= SCENE_MIN_GAP_SECONDS - 1e-6;
  };
  let nonPeakGroups = 0;
  let sceneRotation = 0;
  // The last bar before a peak (build-up) and the first bar after one (the drop): applied after every section is built.
  const rampWindows: Array<{ from: number; to: number }> = [];
  const dropWindows: Array<{ from: number; to: number }> = [];

  // A repeated section (same groupId) replays the first one's look, so a chorus is identical every time it returns.
  const templates = new Map<number, ReplayTemplate>();
  sections.forEach((section, index) => {
    const tier = tiers[index];
    const groupKey = section.groupId ?? -(index + 1);
    const key = (groupKey < 0 ? index : groupKey) + shift; // plugs only
    const colorIndex = groupColors.get(groupKey) ?? key % palette.length;
    const base = palette[colorIndex];
    const accent = palette[(colorIndex + 1) % palette.length];
    const sectionBeats = beats.filter(t => t >= section.startTime && t < section.endTime);
    if (sectionBeats.length === 0) return;
    const N = sectionBeats.length;
    const sectionStart = sectionBeats[0];
    const sectionEnd = Math.max(section.endTime, sectionStart + 0.1);
    const nextIsPeak = tiers[index + 1] === 'peak' && tier !== 'peak';

    const noteWindows = () => {
      // one build-up over the last bar before a peak; skipped when the section is too short to hold flash + ramp
      const from = sectionEnd - flashSeconds;
      if (nextIsPeak && from - sectionStart >= flashSeconds + LOCKED_MIN_FLASH_SECONDS) rampWindows.push({ from, to: sectionEnd });
      // the drop: the first bar after a peak is dark for the local lights (not for a section too short to spare a bar)
      if (index > 0 && tiers[index - 1] === 'peak' && tier !== 'peak' && sectionEnd - sectionStart >= 3 * bar) dropWindows.push({ from: sectionStart, to: sectionStart + bar });
    };

    const template = templates.get(groupKey);
    if (template) {
      const offset = sectionStart - template.start;
      // A repeat that is a little longer than the first one holds its last look; only a repeat at least 1.5 times as
      // long starts the pattern again (a second loop in the last fraction of a second would flash for nothing).
      const loops = Math.max(1, Math.floor((sectionEnd - sectionStart) / template.length + 0.5));
      for (let loop = 0; loop < loops; loop++) {
        const shiftBy = offset + loop * template.length;
        for (const effect of template.effects) {
          const start = effect.startTime + shiftBy;
          if (start >= sectionEnd) continue;
          // a step of a shorter repeat that would last less than the light's own spacing is dropped: the step before it holds,
          // so no light flickers to another look for a fraction of a second at the end of the section
          const kind = kindById.get(effect.lightId);
          const minTail = kind === 'cloud' ? LOCKED_MIN_FLASH_SECONDS : kind === 'slow' ? LOCKED_SLOW_MIN_SPACING : LOCKED_FAST_MIN_SECONDS;
          if (kind && effect.startTime > template.start + 0.5 && sectionEnd - start < minTail) continue;
          const holdsToEnd = loops === 1 && effect.endTime >= template.start + template.length - 1e-6;
          const replay = { ...effect, startTime: start, endTime: holdsToEnd ? sectionEnd : Math.min(effect.endTime + shiftBy, sectionEnd) };
          if (loop > 0 && colorLightIds.has(effect.lightId) && isWhiteRgb(effect.parameters.color) && !isWhiteRgb(base) && !isWhiteRgb(accent)) {
            // the white flash belongs to the section's first downbeat only: a second pass of the pattern starts on the accent colour
            replay.parameters = { ...effect.parameters, color: accent };
          }
          if (isSceneCueParameters(effect.parameters) && stripIds.has(effect.lightId)) {
            // a scene replayed too soon after the strip's last scene (a short repeat) holds its colour instead
            if (sceneGapOk(effect.lightId, start)) lastSceneStart.set(effect.lightId, start);
            else replay.parameters = { color: effect.parameters.color, brightness: effect.parameters.brightness };
          }
          out.push(replay);
        }
      }
      noteWindows();
      return;
    }
    const firstEffect = out.length;

    // A cue on beat `i` of this section (a later cue on the same light and beat replaces an earlier one). A cue with less
    // than the light's own minimum hold left in the section is skipped, so the look before it holds.
    const emit = (light: Light, i: number, rgb: RGB, brightness: number, transition?: number) => {
      if (i < 0 || i >= N) return;
      const start = sectionBeats[i];
      const kind = kindById.get(light.id);
      const minHold = kind === 'cloud' ? LOCKED_MIN_FLASH_SECONDS : kind === 'slow' ? LOCKED_SLOW_MIN_SPACING : LOCKED_FAST_MIN_SECONDS;
      if (i > 0 && sectionEnd - start < minHold) return;
      replaceAt(light, start);
      color(light, start, sectionEnd, rgb, brightness, transition);
    };
    const emitOff = (light: Light, i: number) => {
      if (i < 0 || i >= N || (i > 0 && sectionEnd - sectionBeats[i] < LOCKED_FAST_MIN_SECONDS)) return;
      replaceAt(light, sectionBeats[i]);
      power(light, sectionBeats[i], sectionEnd, false);
    };
    const replaceAt = (light: Light, start: number) => {
      for (let k = out.length - 1; k >= firstEffect; k--) {
        if (out[k].lightId === light.id && Math.abs(out[k].startTime - start) < 1e-6) out.splice(k, 1);
      }
    };

    // Non-peak groups alternate ripple, scene, ripple, ... in order of first appearance (variation 2 starts with a scene).
    let sceneSection = false;
    if (tier !== 'peak') {
      const ordinal = nonPeakGroups++;
      sceneSection = anyScene && sectionEnd - sectionStart >= SCENE_MIN_SECTION_SECONDS && (ordinal + shift) % 2 === 1;
    }
    // In a scene section the strips run one scene each and take no part in the motion below.
    const moving = (list: LightRole[]) => (sceneSection ? list.filter(role => !stripIds.has(role.light.id)) : list);
    const fastStrips = moving(ofKind(strips, 'fast'));
    const fastBulbs = ofKind(bulbs, 'fast');
    const fastAll = moving(sortOrder([...fastStrips, ...fastBulbs]));
    const slowAll = moving(ofKind(colourRoles, 'slow'));
    const cloudAll = moving(ofKind(colourRoles, 'cloud'));
    // strip i changes `offsetIndex(i)` beats after strip 0, left to right; with many strips the spread is squeezed into one step
    const offsetIndex = (i: number, count: number, stepBeats: number) => {
      const spread = count > 1 ? Math.min(1, Math.max(0, stepBeats - 1) / (count - 1)) : 0;
      return Math.floor(i * spread + 1e-9);
    };
    const stepsEvery = (stepBeats: number) => {
      const steps: number[] = [];
      for (let b = 0; b < N; b += stepBeats) steps.push(b);
      // a step with under 2 beats left is skipped: the step before it holds
      while (steps.length > 1 && N - steps[steps.length - 1] < 2) steps.pop();
      return steps;
    };

    if (sceneSection) {
      const sceneBrightness = tier === 'calm' ? LOOK.calm.hold : LOOK.groove.strip;
      strips.forEach((role, i) => {
        const start = sectionBeats[Math.min(offsetIndex(i, strips.length, BEATS_PER_BAR), N - 1)];
        const pool = scenePools[i];
        if (pool.length > 0 && sceneGapOk(role.light.id, start)) {
          lastSceneStart.set(role.light.id, start);
          out.push({
            lightId: role.light.id,
            startTime: start,
            endTime: sectionEnd,
            type: EffectType.Color,
            // the colour is only what the designer preview shimmers in; the scene brings its own colours on the strip
            parameters: { color: base, brightness: sceneBrightness, nativeEffectName: pool[(sceneRotation + i) % pool.length] }
          });
        } else {
          color(role.light, start, sectionEnd, base, sceneBrightness, 2);
        }
      });
      sceneRotation++;
    }

    if (tier === 'calm') {
      // one wave of brightness per step (at least 3.5 s), travelling across the lights; strips fade once toward the accent
      let stepBars = 2 * stride;
      while (stepBars * bar < 3.5) stepBars++;
      const stepBeats = stepBars * BEATS_PER_BAR;
      const steps = stepsEvery(stepBeats);
      const stepSeconds = stepBeats * beatLen;
      const fadeStep = fastStrips.length > 0 && sectionEnd - sectionStart >= 12 && steps.length >= 3 ? Math.max(1, Math.round(steps.length * 0.6)) : -1;
      fastStrips.forEach((role, j) => {
        const off = offsetIndex(j, fastStrips.length, stepBeats);
        steps.forEach((b, k) => emit(role.light, b + off, fadeStep >= 0 && k >= fadeStep ? accent : base,
          k % 2 === 0 ? LOOK.calm.stripHigh : LOOK.calm.stripLow, k === fadeStep ? Math.min(3, stepSeconds) : Math.min(1.5, stepSeconds)));
      });
      fastBulbs.forEach((role, j) => {
        const off = offsetIndex(j, fastBulbs.length, stepBeats);
        steps.forEach((b, k) => emit(role.light, b + off, base, k % 2 === 0 ? LOOK.calm.stripHigh : LOOK.calm.stripLow, Math.min(1.5, stepSeconds)));
      });
      slowAll.forEach((role, j) => {
        if (slowUnison) return emit(role.light, 0, base, LOOK.calm.hold, 2);
        const off = offsetIndex(j, slowAll.length, stepBeats);
        steps.forEach((b, k) => emit(role.light, b + off, base, k % 2 === 0 ? LOOK.calm.slowHigh : LOOK.calm.slowLow, Math.min(1.5, stepSeconds)));
      });
      cloudAll.forEach(role => emit(role.light, 0, base, LOOK.calm.hold, 2));
      whiteStrips.forEach(role => color(role.light, sectionStart, sectionEnd, WHITE, 40));
      plugs.forEach((role, i) => power(role.light, sectionStart, sectionEnd, i === key % plugs.length));
    } else if (tier === 'groove') {
      // strips: a colour step on every bar (base, accent, base, ...) with the ripple
      const stepBeats = BEATS_PER_BAR * stride;
      const steps = stepsEvery(stepBeats);
      fastStrips.forEach((role, j) => {
        const off = offsetIndex(j, fastStrips.length, stepBeats);
        steps.forEach((b, k) => emit(role.light, b + off, k % 2 === 0 ? base : accent, LOOK.groove.strip, 0.3));
      });
      // fast bulbs: an on-beat chase of the section's colour, left to right: each lights for a beat (two when slowed), then dims
      const chaseBeats = 2 * BEATS_PER_BAR * stride;
      const litBeats = stride > 1 ? 2 : 1;
      fastBulbs.forEach((role, j) => {
        const off = Math.floor((j * chaseBeats) / fastBulbs.length);
        if (off > 0) emit(role.light, 0, base, LOOK.groove.dim, 0);
        for (let c = 0; c < N; c += chaseBeats) {
          emit(role.light, c + off, base, LOOK.groove.lit, 0);
          emit(role.light, c + off + litBeats, base, LOOK.groove.dim, 0.2);
        }
      });
      // slow local lights (LIFX): the same chase, each light lit for at least 1.5 s, then dimmed; at most one change per 1.5 s
      const slowCycle = Math.max(slowAll.length, 2) * slowBeats * stride;
      slowAll.forEach((role, j) => {
        if (slowUnison) return emit(role.light, 0, base, LOOK.groove.cloud, 0.5);
        const off = j * slowBeats;
        if (off > 0) emit(role.light, 0, base, LOOK.groove.slowDim, 0);
        for (let c = 0; c < N; c += slowCycle) {
          emit(role.light, c + off, base, LOOK.groove.slowLit, 0);
          emit(role.light, c + off + slowBeats, base, LOOK.groove.slowDim, 0.3);
        }
      });
      cloudAll.forEach(role => emit(role.light, 0, base, LOOK.groove.cloud, 2));
      whiteStrips.forEach(role => color(role.light, sectionStart, sectionEnd, WHITE, 70));
      // plugs toggle in pairs every few bars (never faster than LOCKED_PLUG_MIN_SECONDS)
      const plugBars = Math.max(4, Math.ceil(LOCKED_PLUG_MIN_SECONDS / bar)) * stride;
      plugs.forEach((role, i) => {
        const pair = Math.floor(i / 2);
        for (let k = 0, b = 0; b < N && (k === 0 || sectionBeats[b] <= sectionEnd - LOCKED_PLUG_MIN_SECONDS / 2); k++, b += plugBars * BEATS_PER_BAR) {
          power(role.light, sectionBeats[b], sectionEnd, (k + pair + key) % 2 === 0);
        }
      });
    } else {
      // loud: a white accent on the first bar(s), then bursts. Bars 5 and 6 of every 6-bar phrase are dark rests.
      const flashBeats = Math.ceil(flashSeconds / bar - 1e-6) * BEATS_PER_BAR;
      const canFlash = flashBeats < N && sectionEnd - sectionBeats[flashBeats] >= LOCKED_MIN_FLASH_SECONDS;
      if (canFlash) colourRoles.forEach(role => emit(role.light, 0, WHITE, 100, 0));
      const burstStart = canFlash ? flashBeats : 0;
      cloudAll.forEach(role => emit(role.light, burstStart, base, LOOK.peak.cloud, 2));
      whiteStrips.forEach(role => color(role.light, sectionStart, sectionEnd, WHITE, 70));
      const dirStart = shift === 1 ? 1 : 0;
      const unitBeats = BEATS_PER_BAR * stride;
      const n = fastAll.length;
      for (let u = 0; burstStart + u * unitBeats < N; u++) {
        const at = burstStart + u * unitBeats;
        const phase = u % PEAK_PHRASE_UNITS;
        if (phase >= PEAK_BURST_UNITS) {
          fastAll.forEach(role => emitOff(role.light, at));
          continue;
        }
        const rgb = phase % 2 === 0 ? base : accent;
        const ascending = (u + dirStart) % 2 === 0;
        fastAll.forEach((role, j) => {
          const rank = ascending ? j : n - 1 - j;
          emit(role.light, at, rgb, LOOK.peak.lit, 0);
          if (stride === 1) emit(role.light, at + (n === 1 ? 2 : 1 + Math.round((rank * 2) / (n - 1))), rgb, LOOK.peak.dim, 0.1);
        });
      }
      // slow local lights (LIFX): one burst per slot of at least 1.5 s, alternating A/B, bars 5 and 6 of every 6-slot phrase are dark rests
      const slowUnit = BEATS_PER_BAR * Math.max(stride, slowUnitBars);
      slowAll.forEach((role, j) => {
        if (slowUnison) {
          emit(role.light, burstStart, base, LOOK.peak.lit, 0.5);
          for (let u = 0; burstStart + u * unitBeats < N; u++) {
            const at = burstStart + u * unitBeats;
            const phase = u % PEAK_PHRASE_UNITS;
            if (phase === PEAK_BURST_UNITS) emitOff(role.light, at);
            else if (phase === 0 && u > 0) emit(role.light, at, base, LOOK.peak.lit, 0.5);
          }
          return;
        }
        for (let u = 0; burstStart + u * slowUnit < N; u++) {
          const at = burstStart + u * slowUnit + Math.min(j, slowUnit - 1);
          const phase = u % PEAK_PHRASE_UNITS;
          if (phase >= PEAK_BURST_UNITS) emitOff(role.light, at);
          else emit(role.light, at, phase % 2 === 0 ? base : accent, LOOK.peak.lit, 0);
        }
      });
      plugs.forEach(role => power(role.light, sectionStart, sectionEnd, true));
    }

    // every cue of this section lasts until the same light's next cue (the last one to the section end)
    const byLightHere = new Map<string, NewEffect[]>();
    out.slice(firstEffect).forEach(effect => byLightHere.set(effect.lightId, [...(byLightHere.get(effect.lightId) ?? []), effect]));
    for (const list of byLightHere.values()) {
      list.sort((a, b) => a.startTime - b.startTime);
      list.forEach((effect, k) => {
        if (isSceneCueParameters(effect.parameters)) return;
        effect.endTime = Math.max(effect.startTime + 0.1, list[k + 1] ? list[k + 1].startTime : sectionEnd);
      });
    }

    templates.set(groupKey, { start: sectionStart, length: Math.max(0.5, sectionEnd - sectionStart), effects: out.slice(firstEffect) });
    noteWindows();
  });

  // The build-up before a peak: the last bar ramps every colour light up in the colour it already shows (the cue running
  // then is split), so the colour never changes. Fast lights ramp in two steps (60, then 100), the others in one (85).
  // Scene cues are left alone.
  const ramp = (from: number, to: number, brightness: number, list: LightRole[], transition: number) => {
    for (const role of list) {
      for (const cue of out.filter(e => e.lightId === role.light.id && e.type === EffectType.Color && !isSceneCueParameters(e.parameters))) {
        if (cue.endTime <= from + 1e-6 || cue.startTime >= to - 1e-6) continue;
        if ((cue.parameters.brightness ?? 0) >= brightness) continue;
        if (cue.startTime >= from - 1e-6) {
          cue.parameters = { ...cue.parameters, brightness, buildUp: true };
          continue;
        }
        const end = cue.endTime;
        cue.endTime = from;
        out.push({
          ...cue,
          startTime: from,
          endTime: end,
          parameters: { color: cue.parameters.color, brightness, transition: Math.round(Math.min(transition, end - from) * 1000) / 1000, buildUp: true }
        });
      }
    }
  };
  for (const window of rampWindows) {
    const fast = colourRoles.filter(role => kindById.get(role.light.id) === 'fast');
    ramp(window.from, window.to, LOCKED_RAMP_BRIGHTNESS, colourRoles.filter(role => kindById.get(role.light.id) !== 'fast'), flashSeconds);
    const mid = window.from + (window.to - window.from) / 2;
    ramp(window.from, mid, LOCKED_RAMP_STEPS[0], fast, mid - window.from);
    ramp(mid, window.to, LOCKED_RAMP_STEPS[1], fast, window.to - mid);
  }

  // The drop after a peak: the local lights (not the cloud lights) are dark for one bar. The cue running at the end of
  // the window continues from there.
  for (const window of dropWindows) {
    for (const role of colourRoles.filter(r => kindById.get(r.light.id) !== 'cloud')) {
      const covering = out.filter(e => e.lightId === role.light.id && e.startTime < window.to - 1e-6 && e.endTime > window.from + 1e-6);
      if (covering.length === 0 || covering.some(e => isSceneCueParameters(e.parameters))) continue;
      // The light comes back in the colour it opened the section on (its resting colour): a strip whose second step falls
      // right on the end of the drop would otherwise return on the accent colour.
      const opening = covering.filter(e => e.startTime >= window.from - 1e-6 && e.parameters.color).sort((a, b) => a.startTime - b.startTime)[0];
      let resume = covering.find(e => e.endTime > window.to + 1e-6);
      // a cue that starts a hair after the end of the drop (beat jitter) is the same step: it is absorbed, not left as a sliver
      const near = out.find(e => e.lightId === role.light.id && !covering.includes(e) && !isSceneCueParameters(e.parameters)
        && e.startTime >= window.to - 1e-6 && e.startTime < window.to + 0.12);
      if (near) {
        resume = resume ?? near;
        out.splice(out.indexOf(near), 1);
      }
      const keep = resume
        ? { ...resume, startTime: window.to, parameters: opening && resume.type === EffectType.Color ? { ...resume.parameters, color: opening.parameters.color } : resume.parameters }
        : undefined;
      for (const cue of covering) {
        if (cue.startTime >= window.from - 1e-6) out.splice(out.indexOf(cue), 1);
        else cue.endTime = window.from;
      }
      if (keep) out.push(keep);
      power(role.light, window.from, window.to, false);
    }
  }

  // Slow local lights (LIFX) never change closer than LOCKED_SLOW_MIN_SPACING: when two cues are closer, the later one wins.
  for (const role of colourRoles.filter(r => kindById.get(r.light.id) === 'slow')) {
    const mine = out.filter(e => e.lightId === role.light.id).sort((a, b) => a.startTime - b.startTime);
    const dropped = new Set<NewEffect>();
    mine.forEach((effect, k) => {
      if (k > 0 && effect.startTime - mine[k - 1].startTime < LOCKED_SLOW_MIN_SPACING - 1e-6) dropped.add(mine[k - 1]);
    });
    if (dropped.size > 0) {
      for (let k = out.length - 1; k >= 0; k--) if (dropped.has(out[k])) out.splice(k, 1);
    }
  }

  // Cloud lights (`cloud_iot`): enforce a sliding 60 s cap of CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE (10) calls per device,
  // counting start turn-off (when first cue >= cloud spacing) and end turn-off at `duration`. Optional ramps drop first,
  // then optional peak white accents, then excess base holds if sections are very short (local-first.mdc).
  const isPureWhite = (c?: RGB) => !!c && c.r === 255 && c.g === 255 && c.b === 255;
  for (const role of colourRoles.filter(r => kindById.get(r.light.id) === 'cloud')) {
    const mine = out.filter(e => e.lightId === role.light.id).sort((a, b) => a.startTime - b.startTime);
    if (mine.length === 0) continue;
    const priorityOf = (cue: NewEffect): number => {
      if (cue.parameters.brightness === LOCKED_RAMP_BRIGHTNESS && rampWindows.some(w => cue.startTime >= w.from - 1e-6 && cue.startTime < w.to + 1e-6)) {
        return 1;
      }
      if (isPureWhite(cue.parameters.color)) return 2;
      return 3;
    };
    const buildEvents = (list: NewEffect[]): number[] => {
      const times = list.map(e => e.startTime);
      if (list.length === 0 || list[0].startTime >= TRANSPORT_MIN_CUE_SPACING.cloud_iot) times.unshift(0);
      times.push(effectiveCloudEndTime(out, duration));
      return times.sort((a, b) => a - b);
    };
    while (mine.length > 0) {
      const events = buildEvents(mine);
      let overStart: number | null = null;
      for (let i = 0; i < events.length; i++) {
        if (callsInWindowFrom(events, i) > CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE) {
          overStart = events[i];
          break;
        }
      }
      if (overStart === null) break;
      const windowEnd = overStart + 60 - 1e-6;
      let victimIdx = -1;
      let bestPrio = Number.POSITIVE_INFINITY;
      for (let k = mine.length - 1; k >= 0; k--) {
        const cue = mine[k];
        if (cue.startTime < overStart - 1e-6 || cue.startTime >= windowEnd) continue;
        const prio = priorityOf(cue);
        if (prio < bestPrio || (prio === bestPrio && victimIdx === -1)) {
          bestPrio = prio;
          victimIdx = k;
        }
      }
      if (victimIdx < 0) break;
      const [removed] = mine.splice(victimIdx, 1);
      const outIdx = out.indexOf(removed);
      if (outIdx >= 0) out.splice(outIdx, 1);
      // If a peak white accent was dropped, pull the following section hold back to the section start.
      if (bestPrio === 2 && victimIdx < mine.length && Math.abs(mine[victimIdx].startTime - removed.endTime) <= 0.15) {
        mine[victimIdx].startTime = removed.startTime;
      }
    }
  }

  // Relay switches: enforce >= LOCKED_PLUG_MIN_SECONDS (6 s) and <= floor(duration / 6) cues per plug whenever
  // short user-edited sections push a plug over its per-song relay budget (leaves normal locked shows untouched).
  enforceRelayBudget(out, input.lights, duration, { onlyWhenOverBudget: true });

  // The later cue wins: a cue ends where the light's next cue starts. A strip holds its colour until its own next cue
  // (the ripple makes strip i change a few beats after the section edge), so a strip never goes dark in that stagger.
  const byLight = new Map<string, NewEffect[]>();
  out.forEach(effect => byLight.set(effect.lightId, [...(byLight.get(effect.lightId) ?? []), effect]));
  for (const [lightId, list] of byLight) {
    list.sort((a, b) => a.startTime - b.startTime);
    const isStrip = stripIds.has(lightId);
    const isColorLight = colorLightIds.has(lightId);
    for (let i = 0; i < list.length - 1; i++) {
      const next = Math.max(list[i].startTime + 0.1, list[i + 1].startTime);
      // a colour light holds across a short gap (a section edge, a dropped sliver step); anything longer stays a gap
      const holds = isStrip || (isColorLight && next - list[i].endTime <= 2 * LOCKED_MIN_FLASH_SECONDS);
      list[i].endTime = holds ? next : Math.min(list[i].endTime, next);
    }
  }
  return { effects: out.sort((a, b) => a.startTime - b.startTime) };
}
