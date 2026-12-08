export interface TimelinePoint {
  time: number;
  beat: boolean;
  bass: number;
  mid: number;
  high: number;
  volume: number;
}

export interface Section {
  id: string;
  startTime: number;
  endTime: number;
  sectionType: string; // intro, verse, chorus, bridge, outro
  similarityScore: number;
  isRepeating: boolean;
  label: string;
}

/** A detected note or hit (backend `Onsets`). `pitchHz` is the dominant harmonic pitch estimate; 0 when unknown. */
export interface AudioOnset {
  time: number;
  strength: number;
  pitchHz: number;
  /** Spectral prominence confidence of `pitchHz` in [0, 1] (absent in older analyses). */
  pitchConfidence?: number;
  /**
   * Optional per-band onset strengths (0-100) from the backend (absent in older analyses). Each is the band's spectral
   * flux at this onset divided by a local adaptive floor, so unlike `strength` they are not relative to the song's
   * loudest onset. Bands: bass 20-250 Hz, mid 250-2000 Hz, high 2000-8000 Hz.
   */
  bassStrength?: number;
  midStrength?: number;
  highStrength?: number;
}

export interface AudioAnalysisResult {
  duration: number;
  bpm: number;
  timeline: TimelinePoint[];
  sections?: Section[];
  onsets?: AudioOnset[];
}

export enum LightType {
  LifxBulb = 'lifx_bulb',
  GoveeStrip = 'govee_strip',
  GoveeStripWhite = 'govee_strip_white',
  GoveeBulb = 'govee_bulb',
  GeenioSocket = 'geenio_socket'
}

export interface ColorTheme {
  name: string;
  colors: { r: number; g: number; b: number }[];
  description: string;
}

export const COLOR_THEMES: ColorTheme[] = [
  {
    name: 'Dynamic (Frequency-Based)',
    colors: [], // Empty means use frequency-based colors
    description: 'Colors change based on audio frequencies'
  },
  {
    name: 'Christmas Tree',
    colors: [
      { r: 255, g: 0, b: 0 },    // Red
      { r: 0, g: 200, b: 0 }     // Green
    ],
    description: 'Classic red and green'
  },
  {
    name: 'Advent',
    colors: [
      { r: 138, g: 43, b: 226 }, // Purple
      { r: 255, g: 215, b: 0 }   // Gold
    ],
    description: 'Purple and gold for Advent season'
  },
  {
    name: 'Winter Wonderland',
    colors: [
      { r: 255, g: 255, b: 255 }, // White
      { r: 0, g: 191, b: 255 }    // Deep Sky Blue
    ],
    description: 'Cool white and icy blue'
  },
  {
    name: 'Candy Cane',
    colors: [
      { r: 255, g: 0, b: 0 },    // Red
      { r: 255, g: 255, b: 255 } // White
    ],
    description: 'Red and white stripes'
  },
  {
    name: 'Rainbow',
    colors: [
      { r: 255, g: 0, b: 0 },    // Red
      { r: 255, g: 165, b: 0 },  // Orange
      { r: 255, g: 255, b: 0 },  // Yellow
      { r: 0, g: 255, b: 0 },    // Green
      { r: 0, g: 0, b: 255 },    // Blue
      { r: 138, g: 43, b: 226 }  // Purple
    ],
    description: 'Full spectrum rainbow'
  },
  {
    name: 'Warm White',
    colors: [
      { r: 255, g: 220, b: 180 } // Warm white
    ],
    description: 'Single warm white color'
  },
  {
    name: 'Cool White',
    colors: [
      { r: 200, g: 220, b: 255 } // Cool white
    ],
    description: 'Single cool white color'
  },
  {
    name: 'All Off',
    colors: [
      { r: 0, g: 0, b: 0 }
    ],
    description: 'Keep these lights off'
  },
  {
    name: 'Beat Blink',
    colors: [], // Special handling - uses beat detection
    description: 'Blink lights on beats (single, group, or building)'
  },
  {
    name: 'Govee & LIFX Holiday Scenes',
    colors: [
      { r: 255, g: 0, b: 0 },
      { r: 0, g: 200, b: 0 },
      { r: 255, g: 255, b: 255 }
    ],
    description: 'Built-in Govee Christmas/Winter scenes on Govee devices and native LIFX colorloop/pulse per song section'
  },
  {
    name: 'Scene Choreography',
    colors: [
      { r: 255, g: 0, b: 0 },
      { r: 0, g: 200, b: 0 },
      { r: 255, g: 255, b: 255 },
      { r: 255, g: 180, b: 40 }
    ],
    description: 'Follows the song structure and the house: quiet parts breathe, medium parts chase across the scene, loud parts hit every zone on the beat'
  },
  {
    name: 'Hardware Music Visualizer',
    colors: [
      { r: 255, g: 0, b: 128 },
      { r: 0, g: 128, b: 255 }
    ],
    description: 'Govee hardware music mode on Govee strips/bulbs plus LIFX beat pulses, with very few commands'
  }
];

/** The theme a new show starts with: Scene Choreography (premade scenes and music modes, few commands). */
export const DEFAULT_COLOR_THEME: ColorTheme =
  COLOR_THEMES.find(theme => theme.name === 'Scene Choreography') ?? COLOR_THEMES[0];

export type TransportType = 'local_lan' | 'cloud_iot' | 'relay_switch';

export type FixtureMeshType = 'sconce' | 'lamp_post' | 'strip' | 'bush' | 'tree' | 'window' | 'flood' | 'deer' | 'snowman';

export type LifxEffectName = 'pulse' | 'colorloop' | 'morph' | 'flame';

export type LifxPulseMode = 'blink' | 'breathe' | 'ping' | 'strobe' | 'solid';

export interface Light {
  id: string;
  name: string;
  entityId: string;
  type: LightType;
  position: { x: number; y: number };
  groupId?: string;
  hasSegments?: boolean;
  segmentCount?: number;
  segmentDirection?: 'left-to-right' | 'right-to-left';
  supportedEffects?: string[]; // HA attributes.effect_list
  musicModeEntityId?: string; // wez/govee2mqtt select.<device>_music_mode
  supportedMusicModes?: string[]; // options of musicModeEntityId
  /**
   * wez/govee2mqtt light entity of this same physical strip that reports the big scene list (100+ effects, cloud).
   * Solid color cues keep targeting `entityId` (local, fast); scene cues target this entity (Govee cloud, rate limited).
   */
  sceneEntityId?: string;
  /** effect_list of `sceneEntityId`, read from Home Assistant discovery: the scenes this strip can run. */
  sceneEffects?: string[];
  transportType?: TransportType;
  position3d?: { x: number; y: number; z: number }; // metres, house-local frame
  stripPoints3d?: { x: number; y: number; z: number }[]; // polyline for strips
  fixtureMeshType?: FixtureMeshType;
  anchorId?: string; // id of a named anchor in the 3D scene
  /** Other 3D items that share this light's on/off state (e.g. two trees on one plug). Preview only. */
  alsoAnchorIds?: string[];
  /**
   * `false` leaves this light out of every show (no cues, no turn-on or turn-off, not in the call estimate) without
   * deleting it. Absent or `true`: in the show. See `services/lightsInShow.ts`.
   */
  inShow?: boolean;
  /**
   * Pulse Lock band routing (optional): the frequency band whose pulse this light follows. `all` follows every onset.
   * Used only when "Band routing" in Step 3 is Auto or Manual; it overrides the automatic choice. Absent: automatic
   * (Auto) or the global "Follow" band (Manual). Validated by `sanitizePulseBand` in `services/pulseBandRouting.ts`.
   */
  pulseBand?: 'all' | 'bass' | 'mid' | 'high';
}

/**
 * Transport tier used when a light has no explicit transportType.
 */
export function getDefaultTransportType(type: LightType): TransportType {
  switch (type) {
    case LightType.GoveeBulb:
      return 'cloud_iot';
    case LightType.GeenioSocket:
      return 'relay_switch';
    case LightType.LifxBulb:
    case LightType.GoveeStrip:
    case LightType.GoveeStripWhite:
    default:
      return 'local_lan';
  }
}

export function getTransportType(light: Pick<Light, 'type' | 'transportType'>): TransportType {
  return light.transportType ?? getDefaultTransportType(light.type);
}

/**
 * Home Assistant integration / platform class of a light. Used by `yamlGenerator` call grouping so a slow integration
 * (LIFX ~360 ms per awaited call) is never grouped with a fast one (`govee_light_local` strips ~22 ms).
 */
export type LightIntegration = 'govee_lan' | 'lifx' | 'govee_cloud' | 'relay' | 'other';

/**
 * Measured HA service-call latency class:
 * - `fast`: returns in ~20-50 ms (`govee_light_local` strips, measured median 22 ms); safe for rapid pulsing.
 * - `slow`: blocks ~90-400+ ms per awaited call (LIFX measured ~360 ms, plus `cloud_iot`, `relay_switch`, unknown).
 */
export type LatencyClass = 'fast' | 'slow';

const GOVEE_LAN_ENTITY_MODEL = /^light\.h6\d{3}/i;

/** Determine the HA integration/platform class from the light model (transport tier, type, entity id). */
export function getLightIntegration(light: Pick<Light, 'type' | 'transportType' | 'entityId'>): LightIntegration {
  const transport = getTransportType(light);
  if (transport === 'relay_switch' || light.type === LightType.GeenioSocket || light.entityId?.startsWith('switch.')) {
    return 'relay';
  }
  if (transport === 'cloud_iot') {
    return isGoveeType(light.type) ? 'govee_cloud' : 'other';
  }
  // local_lan
  if (light.type === LightType.LifxBulb) return 'lifx';
  if (light.type === LightType.GoveeStrip || light.type === LightType.GoveeStripWhite) return 'govee_lan';
  if (isGoveeType(light.type) || (light.entityId && GOVEE_LAN_ENTITY_MODEL.test(light.entityId))) return 'govee_lan';
  if (light.entityId && /lifx/i.test(light.entityId)) return 'lifx';
  return 'other';
}

/** Fast vs slow HA service-call latency class for a light. Unknown platforms fail safe as `slow`. */
export function getLatencyClass(light: Pick<Light, 'type' | 'transportType' | 'entityId'>): LatencyClass {
  return getLightIntegration(light) === 'govee_lan' ? 'fast' : 'slow';
}

/** Minimum seconds between direct commands for each transport tier. */
export const TRANSPORT_MIN_CUE_SPACING: Record<TransportType, number> = {
  local_lan: 0,
  cloud_iot: 2.0,
  relay_switch: 0.5
};

export const GOVEE_SCENE_PRESETS: string[] = [
  'Christmas',
  'Christmas Tree',
  'Candy Cane',
  'Snowflake',
  'Sled',
  'Christmas Gift',
  'Winter',
  'Icicle',
  'Aurora',
  'Rainbow',
  'Fireworks',
  'Meteor',
  'Candlelight',
  'Breathe'
];

export const GOVEE_MUSIC_MODE_PRESETS: string[] = [
  'Energic',
  'Rhythm',
  'Spectrum',
  'Rolling',
  'Hopping',
  'Luminous'
];

export const LIFX_EFFECT_PRESETS = ['pulse', 'colorloop', 'morph', 'flame'] as const;

export const LIFX_PULSE_MODES: LifxPulseMode[] = ['blink', 'breathe', 'ping', 'strobe', 'solid'];

export function isGoveeType(type: LightType): boolean {
  return type === LightType.GoveeStrip || type === LightType.GoveeStripWhite || type === LightType.GoveeBulb;
}

export interface LightGroup {
  id: string;
  name: string;
  lightIds: string[];
  color: string;
}

export enum EffectType {
  Color = 'color',
  Brightness = 'brightness',
  OnOff = 'on_off',
  Strobe = 'strobe',
  Rainbow = 'rainbow',
  Colorloop = 'colorloop',
  Scrolling = 'scrolling',
  Pulse = 'pulse'
}

export enum SegmentPattern {
  None = 'none',
  EveryOther = 'every_other',
  Scroll = 'scroll',
  Strobe = 'strobe',
  Wave = 'wave',
  PianoKeys = 'piano_keys'
}

export enum EffectTheme {
  None = 'none',
  Scroll = 'scroll',
  Rainbow = 'rainbow',
  Colorloop = 'colorloop',
  Strobe = 'strobe'
}

export enum GlobalEffectType {
  TopDown = 'top_down',
  MiddleOut = 'middle_out',
  WipeLeft = 'wipe_left',
  WipeRight = 'wipe_right',
  CircleClockwise = 'circle_clockwise',
  CircleCounterClockwise = 'circle_counter_clockwise'
}

export interface Effect {
  id: string;
  lightId: string;
  startTime: number;
  endTime: number;
  type: EffectType;
  parameters: {
    color?: { r: number; g: number; b: number };
    brightness?: number;
    state?: boolean;
    speed?: number;
    // Segment patterns for LED strips
    segmentPattern?: SegmentPattern;
    segmentSpeed?: number; // 1-10
    segmentColors?: { r: number; g: number; b: number }[]; // For multi-color patterns
    // Effect themes for bulbs
    effectTheme?: EffectTheme;
    effectSpeed?: number; // 1-10
    // Pulse effect parameters
    pulseSpeed?: number; // 1-10, pulses per second
    pulseIntensity?: number; // 0-100, brightness variation
    pulseType?: 'brightness' | 'color'; // what to pulse
    // Beat-blink parameters
    beatBlinkEnabled?: boolean;
    beatBlinkMode?: 'single' | 'group' | 'build'; // single light, group, or building up
    beatBlinkLights?: string[]; // which lights to blink
    noteChase?: boolean; // a note-chase cue: export keeps it and never turns it into a built-in effect window
    /** A lyrics color-word cue (imported timings): export keeps it like a note-chase cue. */
    colorWord?: boolean;
    // Pulse Lock cues (planShow's pulse post-pass): kept by the export like note-chase cues. `pulseFlash` marks the short
    // full-brightness flash on a detected note; the cue after it (pulseLock only) is the resting level it returns to.
    pulseLock?: boolean;
    pulseFlash?: boolean;
    /**
     * A visual-concept cue (ADR-010, `piano_keys`): the concept pass drives this light here, so Pulse Lock leaves it alone and
     * the export keeps the cue like a pulse cue. Flashes on a note also carry `pulseFlash`; the cue after is the rest level.
     */
    visualConcept?: boolean;
    /** A build-up ramp cue (planner, last bar before a peak): the colour already showing, brighter. Informational; the exporter ignores it. */
    buildUp?: boolean;
    /**
     * Accent Moment kind (`momentLibrary`): chorus hit, blackout, ripple, etc.
     * Export keeps these like pulse/note-chase overlays; Pulse Lock may still flash other lights.
     */
    moment?: string;
    /** Composer layer tag (informational): base wash, mid motion, or accent hit. */
    layer?: 'base' | 'motion' | 'accent';
    // Native hardware effects (Govee scenes, Govee music modes, LIFX firmware effects)
    nativeEffectName?: string; // exact Govee scene / HA effect_list value
    goveeMusicMode?: string;
    lifxEffect?: LifxEffectName;
    lifxPeriod?: number; // seconds
    lifxCycles?: number;
    lifxMode?: LifxPulseMode;
    transition?: number; // seconds
  };
}

export interface GlobalEffect {
  id: string;
  startTime: number;
  endTime: number;
  globalEffectType: GlobalEffectType;
  affectsAllLights: boolean;
  lightTypeFilter?: LightType[]; // If specified, only affect these light types
  spatialParameters: {
    speed?: number; // 1-10, how fast the effect progresses
    fadeType?: 'instant' | 'fade' | 'wave'; // How lights transition
    color?: { r: number; g: number; b: number }; // Optional color override
    brightness?: number; // Optional brightness override
  };
}

export interface ExportConfig {
  mqttTopic: string;
  scriptName: string;
  transitionSpeed: number;
  useBuiltInEffects?: boolean; // Use built-in light effects (strobe, rainbow) to reduce commands
}

