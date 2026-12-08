import { defineStore } from 'pinia';
import type { Effect, ColorTheme, Section, GlobalEffect, Light, LifxEffectName, TimelinePoint } from '../types/models';
import {
  COLOR_THEMES,
  DEFAULT_COLOR_THEME,
  SegmentPattern,
  EffectTheme,
  EffectType,
  GlobalEffectType,
  LightType,
  GOVEE_SCENE_PRESETS,
  GOVEE_MUSIC_MODE_PRESETS,
  TRANSPORT_MIN_CUE_SPACING,
  getTransportType
} from '../types/models';
import { useAudioStore } from './audioStore';
import { useLightsStore } from './lightsStore';
import { cuesInShow, isInShow, partitionShowCues, showLights } from '../services/lightsInShow';
import { generateGlobalSpatialEffects } from '../services/crossDeviceEffectGenerator';
import { enforceTransportBudgets, enforceTransportSpacing } from '../services/transportLimiter';
import { lifxAccentSeconds } from '../services/sceneChoreographer';
import {
  HOLIDAY_SCENES_THEME,
  MUSIC_VISUALIZER_THEME,
  SCENE_CHOREOGRAPHY_THEME,
  arePlanSettingsEqual,
  computeTimelineHash,
  diffPlanSettings,
  hasTimelineHandEdits,
  isPaletteLockedShow,
  planSettingsFor,
  planShowDetailed,
  routeForTheme,
  restoreGeneratedSnapshot,
  shouldGroupCalls,
  type GeneratedShowSnapshot,
  type PlanSettingsSnapshot
} from '../services/planShow';
import {
  DEFAULT_PULSE_LOCK_SETTINGS,
  sanitizePulseLockSettings,
  pulseLockForNewSong,
  type PulseLockReport,
  type PulseLockSettings
} from '../services/pulseLock';
import { sanitizeVisualConcept, visualConceptForNewSong, type VisualConceptMode, type VisualConceptReport } from '../services/visualConceptPass';
import { buildDirectorChoice, restoreDirectorChoice, type DirectorChoice, type DirectorIntent, type DirectorPick } from '../services/showDirector';
import {
  sanitizeShowSections,
  MIN_SHOW_SECTION_SECONDS,
  type ShowSection
} from '../services/songStructure';
import { buildSongPlan, toShowSections } from '../services/songPlan';
import {
  sanitizeMoments,
  formatMomentsSummary,
  type ShowMoment,
  type MomentReport
} from '../services/momentLibrary';
import { EFFECT_DENSITY_MIN_HOLD, thinLocalEffects, type EffectDensity } from '../services/effectDensity';
import {
  estimateCallsByTransport,
  estimateLaneCalls,
  estimateServiceCalls,
  evaluateCallEstimateWarning,
  type CallEstimateAssessment,
  type LaneCallEstimate,
  type TransportCallBreakdown
} from '../services/showCallEstimate';
import {
  NOTE_CHASE,
  applyNoteChase,
  chaseAccent,
  sanitizeChaseMarkers,
  validateChaseMarker,
  type ChaseDirection,
  type ChaseMarkerReport,
  type NoteChaseMarker
} from '../services/noteChase';
import { sanitizeTimingMarks, type TimingMark } from '../services/timingImport';
import { sanitizeLyricWords, type LyricWord } from '../services/lyricsImport';
import { applyColorWordCues, type ColorWordReport } from '../services/colorWordCues';
import { loadSceneAllowlists, sanitizeSceneAllowlists, saveSceneAllowlists, withThemeAllowlist, type SceneAllowlists } from '../services/sceneAllowlist';
import { cleanSceneNames } from '../services/stripScenes';

interface SectionGrouping {
  sameColor: boolean;
  samePattern: boolean;
}

export type BeatBlinkMode = 'single' | 'group' | 'build';

/** How the YAML exporter writes a show: one script, a script per light with a coordinator, or two lanes (ADR-009). */
export type ExportMode = 'single' | 'per-light' | 'two-lane';

export interface AutoGenerateOptions {
  density?: EffectDensity;
  /** Scene Choreography only: prefer the devices' premade effects, one command per section (default on). */
  premade?: boolean;
  beatBlinkMode?: BeatBlinkMode;
  beatBlinkLights?: string[];
  /** Planned themes: 1, 2 or 3 rotates which palette colour and which light leads (default 1). */
  variation?: number;
  /** Planned palette themes: allow device effects (colorloop, scenes, music modes) that bring their own colours. */
  allowDeviceEffects?: boolean;
  /** Palette-locked shows: strip scene names allowed for this generation (default: the saved list for the theme). */
  sceneAllowlist?: string[];
  /** Planned themes: Pulse Lock settings for this generation (default: the store's saved settings). */
  pulseLock?: PulseLockSettings;
  /** Planned themes: the visual concept for this generation (default: the store's setting). */
  visualConcept?: VisualConceptMode;
}

export { HOLIDAY_SCENES_THEME, MUSIC_VISUALIZER_THEME, SCENE_CHOREOGRAPHY_THEME };

/** Palette-theme variations the user can pick (see `AutoGenerateOptions.variation`). */
export const SHOW_VARIATIONS = [1, 2, 3] as const;

let effectIdCounter = 0;
const nextId = (prefix: string): string =>
  `${prefix}_${Date.now()}_${++effectIdCounter}_${Math.random().toString(36).slice(2, 7)}`;

const HOLIDAY_SCENE_ROTATION = ['Christmas', 'Christmas Tree', 'Candy Cane', 'Snowflake', 'Winter', 'Icicle', 'Christmas Gift', 'Sled'];
/** A19 "LIFX Original" bulbs reject morph/flame (no_matrix_target), which aborts the HA script. */
const LIFX_SAFE_ROTATION: LifxEffectName[] = ['colorloop', 'pulse'];

const reportsEffect = (light: Light, name: 'morph' | 'flame'): boolean =>
  (light.supportedEffects ?? []).some(e => {
    const lower = e.toLowerCase();
    return lower === name || lower === `effect_${name}`;
  });

const lifxHolidayRotation = (light: Light): LifxEffectName[] => {
  const matrix: LifxEffectName[] = [];
  if (reportsEffect(light, 'morph')) matrix.push('morph');
  if (reportsEffect(light, 'flame')) matrix.push('flame');
  return [...matrix, ...LIFX_SAFE_ROTATION];
};

/**
 * Prefer names the device actually reports (case-insensitive). When the device reports a list,
 * the pick always comes from that list; the curated presets are used only when it reports none.
 */
const pickFromCatalog = (deviceList: string[] | undefined, preferred: string[], fallback: string[], index: number): string => {
  const available = deviceList && deviceList.length > 0 ? deviceList : fallback;
  const lower = new Map(available.map(name => [name.toLowerCase(), name]));
  const matches = preferred.map(p => lower.get(p.toLowerCase())).filter((n): n is string => !!n);
  const pool = matches.length > 0 ? matches : available;
  return pool[index % pool.length];
};

const averageEnergy = (points: TimelinePoint[]): number => {
  if (points.length === 0) return 0;
  return points.reduce((sum, p) => sum + (p.bass + p.mid + p.high) / 3, 0) / points.length;
};

interface TimelineState {
  effects: Effect[];
  globalEffects: GlobalEffect[];
  currentTime: number;
  isPlaying: boolean;
  autoGenerated: boolean;
  selectedTheme: ColorTheme | null;
  /** How often LAN lights may change look. Used by every generation, including the automatic one. */
  density: EffectDensity;
  /** Scene Choreography prefers premade device effects and one command per section. */
  premade: boolean;
  /** Planned themes: which palette colour and which light lead (1, 2 or 3). The same value gives the same show. */
  variation: number;
  /** Planned palette themes may use device effects that bring their own colours (off keeps the palette locked). */
  allowDeviceEffects: boolean;
  /** Strip scenes each palette theme may use when device effects are off (theme name to scene names). Saved in the browser. */
  sceneAllowlists: SceneAllowlists;
  sections: Section[];
  sectionGrouping: Map<string, SectionGrouping>;
  /** Note chase ranges the user marked; saved with the show and applied by Scene Choreography. */
  chaseMarkers: NoteChaseMarker[];
  /** Imported MIDI/label/seconds timing; the chase steps these notes when they fall inside a marker. */
  timingMarks: TimingMark[];
  /** Imported word-timed lyrics for color-word cues (saved with the show). */
  lyricWords: LyricWord[];
  /** What the last generation did for each marker (not saved). */
  chaseReports: ChaseMarkerReport[];
  /** What the color-word pass did in the last generation (not saved). */
  colorWordReport: ColorWordReport | null;
  /** Pulse Lock settings: saved inside each show file (on for a new session, peaks scope; a file with none loads off); used by the next generation. */
  pulseLock: PulseLockSettings;
  /** True once the user changed a Pulse Lock setting after the last load or new-song reset (not saved). See `pulseLockForNewSong`. */
  pulseLockEdited: boolean;
  /** What Pulse Lock did in the last generation (not saved; null when it was off). */
  pulseReport: PulseLockReport | null;
  /** The visual concept (ADR-010): saved inside the show file only when not `off`; used by the next generation. */
  visualConcept: VisualConceptMode;
  /** True once the user picked a visual concept after the last load or new-song reset (not saved). Same rule as pulseLockEdited. */
  visualConceptEdited: boolean;
  /** What the visual concept did in the last generation (not saved; null when none was chosen). */
  conceptReport: VisualConceptReport | null;
  /** Settings + counts + timeline hash from the last generation (saved with the show for stale & hand-edit detection). */
  lastGenerated: GeneratedShowSnapshot | null;
  /** The Show Director's pick for this show (ADR-011): saved inside the show file only when the Director made it. Null when unused. */
  directorChoice: DirectorChoice | null;
  /** The feel the Director card has selected (not saved); a saved show restores its own. */
  directorIntent: DirectorIntent;
  /** The export mode the user picked (not saved). Null: automatic, see the `activeExportMode` getter. */
  exportModeChoice: ExportMode | null;
  /**
   * A section the user asked to preview (not saved). The preview player in the Preview step owns the audio and
   * the playhead: it seeks to startTime, plays, and stops at endTime, then clears this. `requestId` makes a repeat
   * request for the same section start playback again.
   */
  sectionPreview: { startTime: number; endTime: number; requestId: number } | null;
  /** The user's edited show sections (saved with the show). Null means the detected sections are used. */
  showSections: ShowSection[] | null;
  /** Accent Moments for the last generation (not always saved; regenerated with the Song Plan when empty). */
  showMoments: ShowMoment[];
  /** Moment apply report from the last planned generate (not saved). */
  momentReport: MomentReport | null;
  /** One-sentence-per-section plan from the last generate (not saved). */
  showPlanSummary: string;
  /** A section edit happened after the effects were generated, so the timeline no longer matches the sections. */
  sectionsChangedSinceGenerate: boolean;
  /** Part of that change is more than a type change (times, names, added or deleted sections). */
  sectionLayoutChanged: boolean;
  /** Undo and redo depths, mirrored from the module-level stacks so buttons can react. */
  undoDepth: number;
  redoDepth: number;
}

let sectionPreviewRequestId = 0;

/** Shortest light cue the timeline editor creates or leaves behind. */
export const MIN_EFFECT_SECONDS = 0.1;
/** Cues closer than this are treated as touching, so an edge drag moves the shared boundary. */
const TOUCH_EPSILON = 0.01;
/** Time differences below this are float noise, not an edit. */
export const TIME_EPSILON = 1e-9;
const MAX_UNDO = 20;
// Snapshots live outside reactive state: a dense show is thousands of effects per entry.
const undoStack: string[] = [];
const redoStack: string[] = [];

const clamp = (value: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, value));

const defaultEffectFor = (light: Light | undefined): Pick<Effect, 'type' | 'parameters'> => {
  if (light?.type === LightType.GeenioSocket) return { type: EffectType.OnOff, parameters: { state: true } };
  if (light?.type === LightType.GoveeStripWhite) return { type: EffectType.Brightness, parameters: { brightness: 100 } };
  return { type: EffectType.Color, parameters: { color: { r: 255, g: 255, b: 255 }, brightness: 100 } };
};

const cloneEffect = (effect: Effect): Effect => JSON.parse(JSON.stringify(effect)) as Effect;

export const useTimelineStore = defineStore('timeline', {
  state: (): TimelineState => ({
    effects: [],
    globalEffects: [],
    currentTime: 0,
    isPlaying: false,
    autoGenerated: false,
    selectedTheme: DEFAULT_COLOR_THEME, // Scene Choreography
    density: 'sparse',
    premade: true,
    variation: 1,
    allowDeviceEffects: false,
    sceneAllowlists: loadSceneAllowlists(),
    sections: [],
    sectionGrouping: new Map(),
    chaseMarkers: [],
    timingMarks: [],
    lyricWords: [],
    chaseReports: [],
    colorWordReport: null,
    pulseLock: { ...DEFAULT_PULSE_LOCK_SETTINGS },
    pulseLockEdited: false,
    pulseReport: null,
    visualConcept: 'off',
    visualConceptEdited: false,
    conceptReport: null,
    lastGenerated: null,
    directorChoice: null,
    directorIntent: 'balanced',
    exportModeChoice: null,
    sectionPreview: null,
    showSections: null,
    showMoments: [],
    momentReport: null,
    showPlanSummary: '',
    sectionsChangedSinceGenerate: false,
    sectionLayoutChanged: false,
    undoDepth: 0,
    redoDepth: 0
  }),

  getters: {
    /**
     * The export mode a show gets until the user picks one. Two-lane (ADR-009) for a show with pulse lock cues (or
     * pulse lock turned on) and for a palette-locked planned theme; the single script for every other show.
     */
    recommendedExportMode: (state): ExportMode => {
      const pulses =
        state.pulseLock.enabled ||
        state.visualConcept !== 'off' ||
        cuesInShow(state.effects, useLightsStore().lights).some(effect => effect.parameters.pulseLock || effect.parameters.visualConcept);
      const paletteLocked = !!state.selectedTheme && isPaletteLockedShow(state.selectedTheme, state.allowDeviceEffects);
      return pulses || paletteLocked ? 'two-lane' : 'single';
    },

    /** The export mode in use: the user's pick, or the recommended one. */
    activeExportMode(): ExportMode {
      return this.exportModeChoice ?? this.recommendedExportMode;
    },

    /** Calls of the two-lane export per script and in total (counted from the generated YAML; see showCallEstimate). */
    estimatedLaneCalls: (state): LaneCallEstimate => {
      const lightsStore = useLightsStore();
      return estimateLaneCalls(cuesInShow(state.effects, lightsStore.lights), lightsStore.lights, useAudioStore().duration, state.globalEffects, lightsStore.canvasSize);
    },

    /** The timeline cues the show may use: the stored cues minus stale ones of lights now switched out of the show. */
    showEffects: (state): Effect[] => cuesInShow(state.effects, useLightsStore().lights),

    /** How many stored cues belong to a light that is now not in the show (hidden until the next generation), in total and per light. */
    staleHiddenCues: (state): { total: number; byLight: Map<string, number> } => {
      const { hidden, hiddenByLight } = partitionShowCues(state.effects, useLightsStore().lights);
      return { total: hidden.length, byLight: hiddenByLight };
    },

    /**
     * Home Assistant service calls the designer exports (counted from the generated YAML; see showCallEstimate): the
     * single script, or in two-lane mode the fast lane, the slow lane and the coordinator together.
     */
    estimatedServiceCalls(): number {
      if (this.activeExportMode === 'two-lane') return this.estimatedLaneCalls.total;
      const lightsStore = useLightsStore();
      // The same shouldGroupCalls the YAML export asks, so the number shown equals the exported script.
      const groupCalls = shouldGroupCalls({ theme: this.selectedTheme, effects: this.showEffects });
      return estimateServiceCalls(this.showEffects, lightsStore.lights, useAudioStore().duration, this.globalEffects, lightsStore.canvasSize, groupCalls);
    },

    /** Per-transport breakdown of what the designer exports (`localFast`, `localSlow`, `cloud`, `relay`, `coordinator`). */
    estimatedCallsByTransport(): TransportCallBreakdown {
      const lightsStore = useLightsStore();
      const twoLane = this.activeExportMode === 'two-lane';
      const groupCalls = twoLane || shouldGroupCalls({ theme: this.selectedTheme, effects: this.showEffects });
      return estimateCallsByTransport(
        this.showEffects,
        lightsStore.lights,
        useAudioStore().duration,
        this.globalEffects,
        lightsStore.canvasSize,
        { groupCalls, twoLane }
      );
    },

    /** Per-transport call warning assessment using the planner's own budget constants (single source of truth). */
    callEstimateAssessment(): CallEstimateAssessment {
      const lightsStore = useLightsStore();
      const audioStore = useAudioStore();
      const genSettings = this.lastGenerated?.settings;
      const themeName = genSettings?.themeName ?? this.selectedTheme?.name ?? DEFAULT_COLOR_THEME.name;
      const theme = COLOR_THEMES.find(t => t.name === themeName) ?? this.selectedTheme ?? DEFAULT_COLOR_THEME;
      const allowDevice = genSettings?.allowDeviceEffects ?? this.allowDeviceEffects;
      const density = genSettings?.density ?? this.density;
      const highCeiling = genSettings?.pulseLock.highCeiling ?? this.pulseLock.highCeiling;
      // a visual concept writes pulse-like cues under the same shared ceiling, so it is judged like Pulse Lock
      const pulseLockEnabled =
        routeForTheme(theme) === 'planned' &&
        ((genSettings?.pulseLock.enabled ?? this.pulseLock.enabled) || (genSettings ? !!genSettings.visualConcept : this.visualConcept !== 'off'));
      const premade = genSettings?.premade ?? this.premade;
      return evaluateCallEstimateWarning({
        breakdown: this.estimatedCallsByTransport,
        lights: lightsStore.lights,
        duration: audioStore.duration,
        density,
        paletteLocked: isPaletteLockedShow(theme, allowDevice),
        highCeiling,
        pulseLockEnabled,
        premade
      });
    },

    /** Snapshot of the current Step 3 controls (compared against `lastGenerated.settings` for stale state). */
    currentPlanSettings(): PlanSettingsSnapshot {
      const audioStore = useAudioStore();
      const themeName = (this.selectedTheme ?? DEFAULT_COLOR_THEME).name;
      return planSettingsFor({
        songKey: audioStore.songKey,
        themeName,
        density: this.density,
        premade: this.premade,
        variation: this.variation,
        allowDeviceEffects: this.allowDeviceEffects,
        sceneAllowlist: this.sceneAllowlists[themeName] ?? [],
        pulseLock: this.pulseLock,
        visualConcept: this.visualConcept,
        lights: useLightsStore().lights
      });
    },

    /** Settings that changed since the last generation (empty when matching or no snapshot recorded). */
    changedSettingsList(): string[] {
      if (!this.autoGenerated || !this.lastGenerated) return [];
      return diffPlanSettings(this.lastGenerated.settings, this.currentPlanSettings);
    },

    /** True when the current Step 3 settings differ from the last generation. */
    isSettingsStale(): boolean {
      if (!this.autoGenerated || !this.lastGenerated) return false;
      return !arePlanSettingsEqual(this.lastGenerated.settings, this.currentPlanSettings);
    },

    /** True when the timeline has hand edits since the last generation (or was loaded without a snapshot). */
    hasHandEdits(): boolean {
      return hasTimelineHandEdits(this.effects, this.globalEffects, this.lastGenerated);
    },

    /** What changed since the Director's pick, in the words `diffPlanSettings` uses; empty when nothing did (or the Director was not used). */
    directorChangedList(): string[] {
      if (!this.directorChoice) return [];
      const changed = diffPlanSettings(this.directorChoice.pickedSettings, this.currentPlanSettings);
      if (this.autoGenerated && this.hasHandEdits) changed.push('timeline edited by hand');
      return changed;
    },

    /** The Director made this show and it has been changed since (a setting, or a hand edit); also true once saved as customised. */
    isDirectorCustomised(): boolean {
      if (!this.directorChoice) return false;
      return this.directorChoice.customised === true || this.directorChangedList.length > 0;
    },

    effectsAtTime: (state) => (time: number) => {
      // Check if there's an active global effect at this time
      const activeGlobalEffect = state.globalEffects.find(
        ge => ge.startTime <= time && ge.endTime >= time
      );
      
      // If there's an active global effect, exclude individual effects
      if (activeGlobalEffect) {
        // Return only effects that are part of the global effect
        // (These will be generated from the global effect)
        return [];
      }
      
      // previews only: a light that is not in the show is never animated (its stale cues are hidden)
      return cuesInShow(state.effects, useLightsStore().lights).filter(
        e => e.startTime <= time && e.endTime >= time
      );
    },
    
    globalEffectsAtTime: (state) => (time: number) => {
      return state.globalEffects.filter(
        ge => ge.startTime <= time && ge.endTime >= time
      );
    },

    effectsForLight: (state) => (lightId: string) => {
      // Always return all effects for this light for timeline display
      // Global effects only affect playback/preview, not the timeline visualization
      return state.effects.filter(e => e.lightId === lightId)
        .sort((a, b) => a.startTime - b.startTime);
    },
    
    getEffectsForLightWithGlobal: (state) => (lightId: string, time: number) => {
      // a light that is not in the show is never animated: not by a global effect and not by a stale cue
      const known = useLightsStore().getLightById(lightId);
      if (known && !isInShow(known)) return [];
      // Check if there's a global effect at this time
      const activeGlobalEffect = state.globalEffects.find(
        ge => ge.startTime <= time && ge.endTime >= time
      );
      
      if (activeGlobalEffect) {
        // Generate effects from global effect for this light
        const lightsStore = useLightsStore();
        const light = lightsStore.getLightById(lightId);
        if (!light) return [];
        
        // Check if this light is affected by the global effect
        if (!activeGlobalEffect.affectsAllLights && activeGlobalEffect.lightTypeFilter) {
          const isAffected = activeGlobalEffect.lightTypeFilter.includes(light.type);
          if (!isAffected) return [];
        }
        
        // Generate effects from global effect
        const generatedEffects = generateGlobalSpatialEffects(
          [light],
          activeGlobalEffect,
          lightsStore.canvasSize
        );
        
        return generatedEffects.filter(e => e.lightId === lightId);
      }
      
      // No global effect, return regular effects
      return state.effects.filter(e => e.lightId === lightId && e.startTime <= time && e.endTime >= time)
        .sort((a, b) => a.startTime - b.startTime);
    },

    sortedEffects: (state) => {
      return [...state.effects].sort((a, b) => a.startTime - b.startTime);
    }
  },

  actions: {
    addEffect(effect: Omit<Effect, 'id'>) {
      const newEffect: Effect = {
        ...effect,
        id: nextId('effect')
      };
      this.effects.push(newEffect);
      return newEffect;
    },

    updateEffect(id: string, updates: Partial<Effect>) {
      const index = this.effects.findIndex(e => e.id === id);
      if (index !== -1) {
        this.effects[index] = { ...this.effects[index], ...updates };
      }
    },

    deleteEffect(id: string) {
      this.effects = this.effects.filter(e => e.id !== id);
    },

    /** The cues just before and after this one on the same light, in time order. */
    effectNeighbours(id: string): { effect: Effect; prev?: Effect; next?: Effect } | null {
      const effect = this.effects.find(e => e.id === id);
      if (!effect) return null;
      const track = this.effects
        .filter(e => e.lightId === effect.lightId)
        .sort((a, b) => a.startTime - b.startTime || a.endTime - b.endTime);
      const index = track.findIndex(e => e.id === id);
      return { effect, prev: track[index - 1], next: track[index + 1] };
    },

    /**
     * Where this cue may go. A move stays between its neighbours' near edges. An edge may push into a neighbour
     * until that neighbour is MIN_EFFECT_SECONDS long. Both ranges always contain the cue's current times.
     * `canResize` is false when the edge range is under 2 × MIN_EFFECT_SECONDS (cues too short or packed too tight).
     */
    retimeBounds(id: string): { moveLo: number; moveHi: number; edgeLo: number; edgeHi: number; canResize: boolean } | null {
      const n = this.effectNeighbours(id);
      if (!n) return null;
      const { effect, prev, next } = n;
      const duration = Math.max(useAudioStore().duration, effect.endTime);
      const edgeLo = Math.max(0, Math.min(prev ? prev.startTime + MIN_EFFECT_SECONDS : 0, effect.startTime));
      const edgeHi = Math.max(next ? next.endTime - MIN_EFFECT_SECONDS : duration, effect.endTime);
      return {
        moveLo: Math.max(0, Math.min(prev ? prev.endTime : 0, effect.startTime)),
        moveHi: Math.max(next ? next.startTime : duration, effect.endTime),
        edgeLo,
        edgeHi,
        canResize: edgeHi - edgeLo >= 2 * MIN_EFFECT_SECONDS
      };
    },

    /**
     * Retime a cue without creating overlaps.
     * - `move`: shift the cue; it stops at its neighbours' edges and the neighbours are never changed.
     * - `edges` (resize, or typed Start/End): a neighbour that touched or would overlap the cue is trimmed or
     *   extended to the new edge, down to MIN_EFFECT_SECONDS, so a shared boundary moves and no gap opens.
     * Returns the applied times (and whether anything changed), or a message when the change is refused.
     */
    retimeEffect(
      id: string,
      startTime: number,
      endTime: number,
      mode: 'move' | 'edges' = 'edges'
    ): { startTime: number; endTime: number; changed: boolean } | string {
      const n = this.effectNeighbours(id);
      const bounds = this.retimeBounds(id);
      if (!n || !bounds) return 'That effect no longer exists.';
      if (!Number.isFinite(startTime) || !Number.isFinite(endTime)) return 'Enter a start and an end time in seconds.';
      const { effect, prev, next } = n;
      let start: number;
      let end: number;
      if (mode === 'move') {
        const length = effect.endTime - effect.startTime;
        // moveHi - length can land a float step below moveLo for a cue that exactly fills its gap
        start = clamp(startTime, bounds.moveLo, Math.max(bounds.moveLo, bounds.moveHi - length));
        end = start + length;
      } else {
        if (!bounds.canResize) return 'This effect is too short or too tightly packed between its neighbours to retime.';
        start = clamp(startTime, bounds.edgeLo, bounds.edgeHi - MIN_EFFECT_SECONDS);
        end = clamp(endTime, start + MIN_EFFECT_SECONDS, bounds.edgeHi);
      }
      const prevEnd = mode === 'edges' && prev && (prev.endTime >= effect.startTime - TOUCH_EPSILON || prev.endTime > start) ? start : prev?.endTime;
      const nextStart = mode === 'edges' && next && (next.startTime <= effect.endTime + TOUCH_EPSILON || next.startTime < end) ? end : next?.startTime;
      // final guard: never a negative time, an inverted or too-short cue, or an inverted neighbour
      // (a move keeps the cue's length, which may already be under the minimum)
      const minLength = mode === 'move' ? Math.min(MIN_EFFECT_SECONDS, effect.endTime - effect.startTime) : MIN_EFFECT_SECONDS;
      // a trimmed neighbour keeps at least min(MIN_EFFECT_SECONDS, its current length)
      const neighbourKeeps = (length: number | undefined, current: number): boolean =>
        length === undefined || length >= Math.min(MIN_EFFECT_SECONDS, current) - TIME_EPSILON;
      const valid = start >= 0 && end >= start && end - start >= minLength - TIME_EPSILON &&
        (!prev || prevEnd === undefined || neighbourKeeps(prevEnd - prev.startTime, prev.endTime - prev.startTime)) &&
        (!next || nextStart === undefined || neighbourKeeps(next.endTime - nextStart, next.endTime - next.startTime));
      if (!valid) return 'That change would leave an effect with a negative or too-short time, so it was not made.';
      const changed = Math.abs(start - effect.startTime) > TIME_EPSILON || Math.abs(end - effect.endTime) > TIME_EPSILON;
      if (!changed) return { startTime: effect.startTime, endTime: effect.endTime, changed };
      const replace = (target: Effect, updates: Partial<Effect>) => {
        const index = this.effects.findIndex(e => e.id === target.id);
        if (index !== -1) this.effects[index] = { ...this.effects[index], ...updates };
      };
      if (prev && prevEnd !== undefined && prevEnd !== prev.endTime) replace(prev, { endTime: prevEnd });
      if (next && nextStart !== undefined && nextStart !== next.startTime) replace(next, { startTime: nextStart });
      replace(effect, { startTime: start, endTime: end });
      return { startTime: start, endTime: end, changed };
    },

    /**
     * Add a cue on a light at a time. Inside an existing cue, that cue is split in two and the second half is
     * returned. In a gap, a new 2 s cue (shortened to fit) with the light's default look is created.
     */
    insertEffectAt(lightId: string, time: number): Effect | string {
      const duration = useAudioStore().duration;
      const at = clamp(time, 0, duration);
      const track = this.effectsForLight(lightId);
      const covering = track.find(e => e.startTime < at && e.endTime > at);
      if (covering) {
        if (at - covering.startTime < MIN_EFFECT_SECONDS || covering.endTime - at < MIN_EFFECT_SECONDS) {
          return 'Too close to the edge of an effect to split it there.';
        }
        const second: Effect = { ...cloneEffect(covering), id: nextId('effect'), startTime: at };
        this.updateEffect(covering.id, { endTime: at });
        this.effects.push(second);
        return second;
      }
      const next = track.find(e => e.startTime >= at);
      const end = Math.min(at + 2, next ? next.startTime : duration);
      if (end - at < MIN_EFFECT_SECONDS) return 'No room for a new effect there.';
      const light = useLightsStore().getLightById(lightId);
      return this.addEffect({ lightId, startTime: at, endTime: end, ...defaultEffectFor(light) });
    },

    /** Copy a cue to just after itself (same length, shortened to fit before the following cue's end). */
    duplicateEffect(id: string): Effect | string {
      const n = this.effectNeighbours(id);
      if (!n) return 'That effect no longer exists.';
      const { effect, next } = n;
      const length = effect.endTime - effect.startTime;
      const hi = next ? next.endTime - MIN_EFFECT_SECONDS : useAudioStore().duration;
      const end = Math.min(effect.endTime + length, hi);
      if (end - effect.endTime < MIN_EFFECT_SECONDS) return 'No room after this effect for a copy.';
      if (next && next.startTime < end) this.updateEffect(next.id, { startTime: end });
      const copy: Effect = { ...cloneEffect(effect), id: nextId('effect'), startTime: effect.endTime, endTime: end };
      this.effects.push(copy);
      return copy;
    },

    historySnapshot(): string {
      return JSON.stringify({
        effects: this.effects,
        globalEffects: this.globalEffects,
        showSections: this.showSections,
        sectionsChangedSinceGenerate: this.sectionsChangedSinceGenerate,
        sectionLayoutChanged: this.sectionLayoutChanged,
        autoGenerated: this.autoGenerated,
        selectedTheme: this.selectedTheme,
        chaseReports: this.chaseReports,
        lastGenerated: this.lastGenerated,
        directorChoice: this.directorChoice
      });
    },

    restoreSnapshot(snapshot: string) {
      const s = JSON.parse(snapshot);
      this.effects = s.effects;
      this.globalEffects = s.globalEffects;
      this.showSections = s.showSections;
      this.sectionsChangedSinceGenerate = s.sectionsChangedSinceGenerate;
      this.sectionLayoutChanged = s.sectionLayoutChanged;
      this.autoGenerated = s.autoGenerated;
      this.selectedTheme = s.selectedTheme;
      this.chaseReports = s.chaseReports;
      this.lastGenerated = s.lastGenerated ?? null;
      this.directorChoice = s.directorChoice ?? null;
    },

    /** Record the timeline as it was before a user edit (default: now), so Undo can return to it. */
    checkpoint(snapshot?: string) {
      undoStack.push(snapshot ?? this.historySnapshot());
      if (undoStack.length > MAX_UNDO) undoStack.shift();
      redoStack.length = 0;
      this.undoDepth = undoStack.length;
      this.redoDepth = 0;
    },

    undo() {
      const previous = undoStack.pop();
      if (!previous) return;
      redoStack.push(this.historySnapshot());
      this.restoreSnapshot(previous);
      this.undoDepth = undoStack.length;
      this.redoDepth = redoStack.length;
    },

    redo() {
      const following = redoStack.pop();
      if (!following) return;
      undoStack.push(this.historySnapshot());
      this.restoreSnapshot(following);
      this.undoDepth = undoStack.length;
      this.redoDepth = redoStack.length;
    },

    clearHistory() {
      undoStack.length = 0;
      redoStack.length = 0;
      this.undoDepth = 0;
      this.redoDepth = 0;
    },

    setShowMomentAccepted(id: string, accepted: boolean) {
      const moment = this.showMoments.find(m => m.id === id);
      if (!moment || moment.accepted === accepted) return;
      moment.accepted = accepted;
      this.sectionsChangedSinceGenerate = true;
    },

    clearShowMoments() {
      this.showMoments = [];
      this.momentReport = null;
    },

    clearEffects() {
      this.sectionPreview = null; // also covers regenerate: autoGenerateEffects clears first
      this.effects = [];
      this.globalEffects = [];
      this.autoGenerated = false;
      this.chaseReports = [];
      this.pulseReport = null;
      this.conceptReport = null;
      this.lastGenerated = null;
    },

    /** Restore a saved generation snapshot (validated) and sync the matching Step 3 controls when present. */
    setLastGenerated(value: unknown, syncControls = false) {
      // a saved show always belongs to the analysis loaded with it: the song key is rewritten so a reload (no audio file,
      // the show's name as label) never looks like a different song
      const safe = restoreGeneratedSnapshot(value, useAudioStore().analysisResult);
      this.lastGenerated = safe ?? null;
      if (safe && syncControls) {
        const s = safe.settings;
        const foundTheme = COLOR_THEMES.find(t => t.name === s.themeName);
        if (foundTheme) this.selectedTheme = foundTheme;
        this.density = s.density;
        this.premade = s.premade;
        this.variation = s.variation;
        this.allowDeviceEffects = s.allowDeviceEffects;
        this.pulseLock = s.pulseLock;
        this.pulseLockEdited = false; // loaded from a show, not chosen by the user
        this.visualConcept = s.visualConcept ?? 'off';
        // the strip scenes the show was generated with, for its theme. In memory only: this browser's saved
        // list (localStorage) is the user's own default and a loaded show must not overwrite it.
        this.sceneAllowlists = withThemeAllowlist(this.sceneAllowlists, s.themeName, s.sceneAllowlist);
      }
    },

    /** Pick the export mode (null returns to the automatic choice). Not saved with the show. */
    setExportMode(mode: ExportMode | null) {
      this.exportModeChoice = mode === 'single' || mode === 'per-light' || mode === 'two-lane' ? mode : null;
    },

    /** Replace the Pulse Lock settings (validated). Takes effect the next time a show is generated. */
    setPulseLockSettings(value: unknown) {
      this.pulseLock = sanitizePulseLockSettings(value);
      this.pulseLockEdited = false; // a load (saved show), not a choice of the user
    },

    /** Choose the visual concept (validated: anything unknown is `off`). Takes effect the next time a show is generated. */
    setVisualConcept(value: unknown) {
      this.visualConcept = sanitizeVisualConcept(value);
      this.visualConceptEdited = false; // a load (saved show), not a choice of the user
    },

    /** The user picked a visual concept in the style controls (validated). Kept when a new song is analyzed. */
    chooseVisualConcept(value: unknown) {
      this.visualConcept = sanitizeVisualConcept(value);
      this.visualConceptEdited = true;
    },

    /**
     * A NEW song was analyzed: a concept left over from a saved show that the user has not touched since loading goes back to off
     * (same rule as Pulse Lock). Returns true when it did, so the uploader can say so.
     */
    resetVisualConceptForNewSong(): boolean {
      const next = visualConceptForNewSong(this.visualConcept, this.visualConceptEdited);
      if (next === this.visualConcept) return false;
      this.visualConcept = next;
      return true;
    },

    /** Change some Pulse Lock settings (validated together). */
    updatePulseLock(changes: Partial<PulseLockSettings>) {
      this.pulseLock = sanitizePulseLockSettings({ ...this.pulseLock, ...changes });
      this.pulseLockEdited = true;
    },

    /**
     * A NEW song was analyzed: settings left over from an old saved show (Pulse Lock off, untouched since loading)
     * give way to the new default. Settings the user changed are kept. Never called when a show is loaded.
     */
    resetPulseLockForNewSong() {
      this.pulseLock = pulseLockForNewSong(this.pulseLock, this.pulseLockEdited);
    },

    /**
     * Make the show the Director picked: put its settings in the Step 3 controls, generate with them exactly as the Generate button would,
     * and remember the pick (with the settings the generation really used, so "Customised" compares like with like). The caller confirms
     * hand edits and records the undo checkpoint first. Returns false (nothing changed) for a theme this build does not know, or when
     * there is no analysis or no light in the show.
     */
    applyDirectorPick(pick: DirectorPick): boolean {
      const s = pick.candidate.settings;
      const theme = COLOR_THEMES.find(t => t.name === s.themeName);
      if (!theme || !useAudioStore().hasAnalysis || useLightsStore().lights.length === 0) return false;
      this.selectedTheme = theme;
      this.density = s.density;
      this.premade = s.premade;
      this.variation = s.variation;
      this.allowDeviceEffects = s.allowDeviceEffects;
      this.pulseLock = sanitizePulseLockSettings(s.pulseLock);
      this.pulseLockEdited = true;
      this.visualConcept = sanitizeVisualConcept(s.visualConcept);
      this.visualConceptEdited = true;
      this.autoGenerateEffects();
      if (!this.lastGenerated) return false;
      this.directorChoice = buildDirectorChoice(pick, this.lastGenerated.settings);
      this.directorIntent = pick.intent;
      return true;
    },

    /** Restore the Director's saved choice from a show file (validated; the song key follows the loaded analysis). Anything unusable clears it. */
    setDirectorChoice(value: unknown) {
      this.directorChoice = restoreDirectorChoice(value, useAudioStore().analysisResult);
      if (this.directorChoice) this.directorIntent = this.directorChoice.intent;
    },

    /** The user picked a feel on the Director card before making a show. */
    setDirectorIntent(intent: DirectorIntent) {
      this.directorIntent = intent;
    },

    /** A NEW song was analyzed: the Director's pick belonged to the old one. Never called when a show is loaded. */
    resetDirectorForNewSong() {
      this.directorChoice = null;
      this.directorIntent = 'balanced';
    },

    /** Add a note chase marker. Returns an error message (nothing added) or null. */
    addChaseMarker(startTime: number, endTime: number, direction: ChaseDirection = 'up'): string | null {
      if (this.chaseMarkers.length >= NOTE_CHASE.maxMarkers) return `You can have at most ${NOTE_CHASE.maxMarkers} markers.`;
      const problem = validateChaseMarker({ startTime, endTime }, this.chaseMarkers, useAudioStore().duration);
      if (problem) return problem;
      this.chaseMarkers = [...this.chaseMarkers, { id: nextId('chase'), startTime, endTime, direction }]
        .sort((a, b) => a.startTime - b.startTime);
      return null;
    },

    /** Change a marker. Returns an error message (nothing changed) or null. */
    updateChaseMarker(id: string, updates: Partial<Pick<NoteChaseMarker, 'startTime' | 'endTime' | 'direction'>>): string | null {
      const current = this.chaseMarkers.find(m => m.id === id);
      if (!current) return 'That marker no longer exists.';
      const next: NoteChaseMarker = {
        ...current,
        ...updates,
        direction: (updates.direction ?? current.direction) === 'down' ? 'down' : 'up'
      };
      const problem = validateChaseMarker(next, this.chaseMarkers.filter(m => m.id !== id), useAudioStore().duration);
      if (problem) return problem;
      this.chaseMarkers = this.chaseMarkers.map(m => (m.id === id ? next : m)).sort((a, b) => a.startTime - b.startTime);
      return null;
    },

    deleteChaseMarker(id: string) {
      this.chaseMarkers = this.chaseMarkers.filter(m => m.id !== id);
    },

    setTimingMarks(marks: TimingMark[]) {
      this.timingMarks = sanitizeTimingMarks(marks);
    },

    setLyricWords(words: LyricWord[] | unknown) {
      this.lyricWords = sanitizeLyricWords(words, useAudioStore().duration);
      this.colorWordReport = null;
    },

    /** Restore markers and imported timing from a saved show (validated; a show without them clears both). */
    setChaseData(markers: unknown, marks: unknown) {
      this.chaseMarkers = sanitizeChaseMarkers(markers, useAudioStore().duration);
      this.timingMarks = sanitizeTimingMarks(marks);
      this.chaseReports = [];
    },

    clearChaseData() {
      this.chaseMarkers = [];
      this.timingMarks = [];
      this.lyricWords = [];
      this.chaseReports = [];
      this.colorWordReport = null;
    },

    /** Replace the timeline with a saved or imported show (counts as generated, so Step 3 keeps it). */
    loadEffects(effects: Effect[], globalEffects: GlobalEffect[] = []) {
      this.sectionPreview = null;
      this.pulseReport = null; // a loaded show was not generated here: no report for it
      this.conceptReport = null;
      this.colorWordReport = null;
      this.lastGenerated = null; // caller restores saved snapshot afterwards when present
      this.directorChoice = null; // likewise: the loader restores a saved choice (setDirectorChoice) when the show has one
      this.effects = effects.map(e => ({ ...e, parameters: { ...e.parameters } }));
      this.globalEffects = globalEffects.map(g => ({ ...g, spatialParameters: { ...g.spatialParameters } }));
      this.autoGenerated = this.effects.length > 0 || this.globalEffects.length > 0;
      this.currentTime = 0;
      this.isPlaying = false;
      // a different show: its own sections (if saved) are restored by the caller afterwards
      this.showSections = null;
      this.sectionsChangedSinceGenerate = false;
      this.sectionLayoutChanged = false;
      this.clearHistory();
    },
    
    addGlobalEffect(globalEffect: Omit<GlobalEffect, 'id'>) {
      const newGlobalEffect: GlobalEffect = {
        ...globalEffect,
        id: nextId('global_effect')
      };
      this.globalEffects.push(newGlobalEffect);
      return newGlobalEffect;
    },
    
    updateGlobalEffect(id: string, updates: Partial<GlobalEffect>) {
      const index = this.globalEffects.findIndex(ge => ge.id === id);
      if (index !== -1) {
        this.globalEffects[index] = { ...this.globalEffects[index], ...updates };
      }
    },
    
    deleteGlobalEffect(id: string) {
      this.globalEffects = this.globalEffects.filter(ge => ge.id !== id);
    },
    
    getGlobalEffectsAtTime(time: number): GlobalEffect[] {
      return this.globalEffects.filter(
        ge => ge.startTime <= time && ge.endTime >= time
      );
    },

    /** Replace one theme's allowed strip scenes (validated, saved in the browser). An empty list removes the entry. */
    setSceneAllowlist(themeName: string, names: string[]) {
      const next = { ...this.sceneAllowlists, [themeName]: cleanSceneNames(names) };
      this.sceneAllowlists = sanitizeSceneAllowlists(next);
      saveSceneAllowlists(this.sceneAllowlists);
    },

    /** Allow or forbid one scene for a theme (checkbox in the style controls). */
    setSceneAllowed(themeName: string, scene: string, allowed: boolean) {
      const current = this.sceneAllowlists[themeName] ?? [];
      const key = scene.toLowerCase();
      const rest = current.filter(name => name.toLowerCase() !== key);
      this.setSceneAllowlist(themeName, allowed ? [...rest, scene] : rest);
    },

    autoGenerateEffects(options: AutoGenerateOptions = {}) {
      const audioStore = useAudioStore();
      const lightsStore = useLightsStore();

      if (!audioStore.hasAnalysis || lightsStore.lights.length === 0) {
        return;
      }

      this.clearEffects();
      this.sectionsChangedSinceGenerate = false;
      this.sectionLayoutChanged = false;

      const theme: ColorTheme = this.selectedTheme ?? DEFAULT_COLOR_THEME;
      const timeline = audioStore.timeline;
      const lights = showLights(lightsStore.lights); // lights switched out of the show get no cue from any generator below
      const usedSettings = planSettingsFor({
        songKey: audioStore.songKey,
        themeName: theme.name,
        density: options.density ?? this.density,
        premade: options.premade ?? this.premade,
        variation: options.variation ?? this.variation,
        allowDeviceEffects: options.allowDeviceEffects ?? this.allowDeviceEffects,
        sceneAllowlist: options.sceneAllowlist ?? this.sceneAllowlists[theme.name] ?? [],
        pulseLock: options.pulseLock ?? this.pulseLock,
        visualConcept: options.visualConcept ?? this.visualConcept,
        lights: lightsStore.lights
      });
      const finalize = () => {
        this.autoGenerated = true;
        this.lastGenerated = {
          settings: usedSettings,
          effectCount: this.showEffects.length,
          callCount: this.estimatedServiceCalls,
          pulsesKept: this.pulseReport?.pulsesKept ?? 0,
          timelineHash: computeTimelineHash(this.effects, this.globalEffects)
        };
      };

      // Get ALL RGB lights (they can ALL change colors!)
      const rgbLights = lights.filter(l => 
        l.type === LightType.LifxBulb || l.type === LightType.GoveeBulb || l.type === LightType.GoveeStrip
      );
      const whiteLights = lights.filter(l => l.type === LightType.GoveeStripWhite);
      const sockets = lights.filter(l => l.type === LightType.GeenioSocket);

      // Check if theme is "All Off"
      const isAllOff = theme.name === 'All Off';
      if (isAllOff) {
        // Skip all effect generation - lights stay off
        finalize();
        return;
      }

      // Every palette theme (and Scene Choreography) is planned from the song sections: deterministic, one look per
      // section group, palette-locked unless the palette is multicolor or device effects are allowed.
      // Only Beat Blink, Dynamic and All Off use the per-beat generator below.
      if (routeForTheme(theme) === 'planned') {
        const planned = planShowDetailed({
          lights: lightsStore.lights, // the whole rig: the planner keeps the in-show lights itself, and placement order (the concept's strip order) needs every light
          timeline,
          sections: this.getShowSections(audioStore.duration, timeline),
          bpm: audioStore.bpm,
          duration: audioStore.duration,
          theme,
          density: usedSettings.density,
          premade: usedSettings.premade,
          variation: usedSettings.variation,
          allowDeviceEffects: usedSettings.allowDeviceEffects,
          sceneAllowlist: usedSettings.sceneAllowlist,
          pulseLock: usedSettings.pulseLock,
          visualConcept: usedSettings.visualConcept ?? 'off',
          onsets: audioStore.analysisResult?.onsets,
          moments: this.showMoments.length > 0 ? this.showMoments : undefined,
          autoMoments: true,
          newId: () => nextId('effect')
        });
        this.effects = planned.effects;
        this.pulseReport = planned.pulse;
        this.conceptReport = planned.concept;
        this.showMoments = planned.moments ?? [];
        this.momentReport = planned.momentReport ?? null;
        this.showPlanSummary = planned.showPlanSummary ?? '';
        // Note chase goes in LAST: thinning and the transport limiter have already run on the base show, so
        // they can never remove a chase cue. The chase trims the base cues of the chase lights inside each marker.
        if (this.chaseMarkers.length > 0) {
          const chase = applyNoteChase(this.effects, {
            markers: this.chaseMarkers,
            lights,
            timingMarks: this.timingMarks,
            onsets: audioStore.analysisResult?.onsets,
            timeline,
            accent: chaseAccent(theme.colors),
            newId: () => nextId('effect')
          });
          this.effects = chase.effects;
          this.chaseReports = chase.reports;
        }
        // Color-word flashes last: sparse accents from imported lyrics (local-LAN RGB only).
        if (this.lyricWords.length > 0) {
          const colored = applyColorWordCues(this.effects, {
            words: this.lyricWords,
            lights,
            songDuration: audioStore.duration,
            newId: () => nextId('effect')
          });
          this.effects = colored.effects;
          this.colorWordReport = colored.report;
        } else {
          this.colorWordReport = null;
        }
        finalize();
        return;
      }

      // Section-level native hardware effects (few commands, no per-frame cues)
      if (theme.name === HOLIDAY_SCENES_THEME || theme.name === MUSIC_VISUALIZER_THEME) {
        this.generateNativeSectionEffects(theme, lights, audioStore.duration, audioStore.bpm, timeline);
        this.effects = enforceTransportSpacing(enforceTransportBudgets(this.effects, lights, audioStore.duration), lights);
        finalize();
        return;
      }

      // Check if theme is "Beat Blink"
      const isBeatBlink = theme.name === 'Beat Blink';
      
      // Check if using theme colors or dynamic frequency-based colors
      const useDynamicColors = theme.colors.length === 0 || theme.name === 'Dynamic (Frequency-Based)';
      const themeColors = theme.colors;

      const beatBlinkMode: BeatBlinkMode = options.beatBlinkMode ?? 'single';
      const selectedBlinkLights = (options.beatBlinkLights ?? []).filter(id => rgbLights.some(l => l.id === id));
      const beatBlinkLights = selectedBlinkLights.length > 0 ? selectedBlinkLights : rgbLights.map(l => l.id);

      // Rate-limited transports: next time each light may receive a direct cue
      const nextCueAllowed = new Map<string, number>();
      const cueSpacing = (light: Light) => TRANSPORT_MIN_CUE_SPACING[getTransportType(light)];

      // RANDOMIZATION: Generate a random seed for this generation to create variation
      // This ensures regenerate button produces different results
      const randomSeed = Math.random() * 1000;
      const randomChoice = <T>(arr: T[]): T => arr[Math.floor(Math.random() * arr.length)];

      // Shuffle light order slightly for variety (but keep some structure)
      // Safety check: ensure we have lights to process
      if (rgbLights.length === 0) {
        console.warn('No RGB lights found for effect generation');
        finalize();
        return;
      }
      
      const shuffledRgbLights = [...rgbLights];
      // Fisher-Yates shuffle with seed influence
      for (let i = shuffledRgbLights.length - 1; i > 0; i--) {
        const j = Math.floor((Math.random() + randomSeed / 1000) * (i + 1));
        [shuffledRgbLights[i], shuffledRgbLights[j]] = [shuffledRgbLights[j], shuffledRgbLights[i]];
      }

      // All lights will respond to all frequencies dynamically
      // No more "favored" frequencies - they change based on what's playing

      let beatCount = 0;

      for (let i = 0; i < timeline.length; i++) {
        const point = timeline[i];
        const nextPoint = timeline[i + 1];
        if (!nextPoint) break;

        // Get current section for grouping logic
        const currentSection = this.getSectionAtTime(point.time);
        const sectionGrouping = currentSection ? this.getGroupingForSection(currentSection.id) : null;
        
        // Determine base color for section grouping (if enabled)
        let sectionBaseColor: { r: number; g: number; b: number } | null = null;
        if (currentSection && sectionGrouping?.sameColor) {
          // Calculate dominant frequency for this section
          const sectionPoints = timeline.filter(p => 
            p.time >= currentSection.startTime && p.time <= currentSection.endTime
          );
          if (sectionPoints.length > 0) {
            const avgBass = sectionPoints.reduce((sum, p) => sum + p.bass, 0) / sectionPoints.length;
            const avgMid = sectionPoints.reduce((sum, p) => sum + p.mid, 0) / sectionPoints.length;
            const avgHigh = sectionPoints.reduce((sum, p) => sum + p.high, 0) / sectionPoints.length;
            
            if (avgBass >= avgMid && avgBass >= avgHigh) {
              sectionBaseColor = { r: 255, g: 100, b: 0 };
            } else if (avgMid >= avgBass && avgMid >= avgHigh) {
              sectionBaseColor = { r: 0, g: 200, b: 100 };
            } else {
              sectionBaseColor = { r: 100, g: 150, b: 255 };
            }
          }
        }

        // Handle Beat Blink theme
        if (isBeatBlink && point.beat) {
          if (beatBlinkMode === 'single') {
            // Blink one light per beat, rotating through the participating lights
            const lightId = beatBlinkLights[beatCount % beatBlinkLights.length];
            beatCount++;
            
            this.addEffect({
              lightId,
              startTime: point.time,
              endTime: point.time + 0.1,
              type: EffectType.Color,
              parameters: {
                color: { r: 255, g: 255, b: 255 },
                brightness: 100,
                beatBlinkEnabled: true,
                beatBlinkMode: 'single'
              }
            });
            
            this.addEffect({
              lightId,
              startTime: point.time + 0.1,
              endTime: Math.max(nextPoint.time, point.time + 0.15),
              type: EffectType.Color,
              parameters: {
                color: { r: 0, g: 0, b: 0 },
                brightness: 0,
                beatBlinkEnabled: true,
                beatBlinkMode: 'single'
              }
            });
          } else if (beatBlinkMode === 'group') {
            // Blink all selected lights together
            beatBlinkLights.forEach(lightId => {
              this.addEffect({
                lightId,
                startTime: point.time,
                endTime: point.time + 0.1,
                type: EffectType.Color,
                parameters: {
                  color: { r: 255, g: 255, b: 255 },
                  brightness: 100,
                  beatBlinkEnabled: true,
                  beatBlinkMode: 'group'
                }
              });
              
              this.addEffect({
                lightId,
                startTime: point.time + 0.1,
                endTime: Math.max(nextPoint.time, point.time + 0.15),
                type: EffectType.Color,
                parameters: {
                  color: { r: 0, g: 0, b: 0 },
                  brightness: 0,
                  beatBlinkEnabled: true,
                  beatBlinkMode: 'group'
                }
              });
            });
          } else if (beatBlinkMode === 'build') {
            // Build up: more lights as intensity increases
            const intensity = (point.bass + point.mid + point.high) / 3;
            const numLights = Math.min(beatBlinkLights.length, Math.max(1, Math.floor(intensity / 20)));
            
            beatBlinkLights.slice(0, numLights).forEach(lightId => {
              this.addEffect({
                lightId,
                startTime: point.time,
                endTime: point.time + 0.15,
                type: EffectType.Color,
                parameters: {
                  color: { r: 255, g: 255, b: 255 },
                  brightness: 100,
                  beatBlinkEnabled: true,
                  beatBlinkMode: 'build'
                }
              });
              
              this.addEffect({
                lightId,
                startTime: point.time + 0.15,
                endTime: Math.max(nextPoint.time, point.time + 0.2),
                type: EffectType.Color,
                parameters: {
                  color: { r: 0, g: 0, b: 0 },
                  brightness: 0,
                  beatBlinkEnabled: true,
                  beatBlinkMode: 'build'
                }
              });
            });
          }
          continue; // Skip normal effect generation for beat-blink theme
        }

        // Each light responds to ALL frequencies dynamically
        // Use shuffled order for variety, but track original index for some calculations
        shuffledRgbLights.forEach((light, shuffledIndex) => {
          // Safety check: skip if light is undefined
          if (!light) return;

          // Cloud-backed bulbs get at most one direct cue per spacing window
          const spacing = cueSpacing(light);
          if (spacing > 0 && point.time < (nextCueAllowed.get(light.id) ?? 0)) return;
          
          const originalIndex = rgbLights.findIndex(l => l && l.id === light.id);
          const lightIndex = originalIndex >= 0 ? originalIndex : shuffledIndex;
          
          let r = 0, g = 0, b = 0, brightness = 0;
          
          // GRADUAL VOLUME GATE: Lights activate progressively as volume increases
          // At low volume: only first few lights active
          // At medium volume: half the lights active
          // At high volume: all lights active
          const overallEnergy = (point.bass + point.mid + point.high) / 3;
          
          // IMPROVED: More permissive thresholds with randomness
          // Base threshold is lower, and we add randomness so lights activate more often
          const baseThreshold = 15; // Very low base threshold to ensure activation
          const increment = 3; // Smaller increment between lights
          const maxThreshold = 60; // Lower max threshold so more lights activate
          
          // Add randomness to threshold (±8) so same light doesn't always have same threshold
          const randomThresholdOffset = (Math.sin(randomSeed + lightIndex * 7 + i * 3) * 8);
          const volumeThreshold = Math.min(
            baseThreshold + (lightIndex * increment) + randomThresholdOffset, 
            maxThreshold
          );
          
          // More permissive: Activate if volume OR energy is high enough
          // Also add some randomness to activation chance
          const randomActivationBoost = Math.random() * 8; // 0-8 random boost (increased)
          const effectiveVolume = point.volume + randomActivationBoost;
          const effectiveEnergy = overallEnergy + randomActivationBoost;
          
          // Fallback: If volume is high (>60), activate ALL lights regardless of threshold
          const forceActivate = point.volume > 60;
          
          // Special case: First few lights are extra sensitive for quiet intros
          const isEarlyLight = lightIndex < 3;
          const hasAnyAudio = point.volume > 10 || overallEnergy > 8; // Lower thresholds
          
          // More permissive: Skip only if BOTH volume AND energy are below threshold
          // This ensures lights activate more often
          // Also ensure at least some lights always activate (every 3rd light minimum)
          const shouldAlwaysActivate = (lightIndex % 3 === 0) && hasAnyAudio;
          
          // Even more permissive: lower the energy threshold check
          if (!forceActivate && !(isEarlyLight && hasAnyAudio) && !shouldAlwaysActivate &&
              effectiveVolume < volumeThreshold && effectiveEnergy < 20) { // Lowered from 25 to 20
            return; // Light stays off
          }
          
          // Apply section grouping for color (if enabled)
          if (sectionBaseColor && sectionGrouping?.sameColor) {
            r = sectionBaseColor.r;
            g = sectionBaseColor.g;
            b = sectionBaseColor.b;
          } else {
            // Choose color based on mode (theme colors OR dynamic frequency-based)
            if (useDynamicColors) {
              // DYNAMIC MODE: Lights change colors based on strongest frequency at each moment
              // Small offset per light so they don't all change at exactly the same time (creates waves)
              // Early lights have lower thresholds for quiet sections
              // Add randomness to offset for variety
              const baseOffset = lightIndex * 2;
              const randomOffset = Math.random() * 3; // 0-3 random offset
              const offset = baseOffset + randomOffset;
              const freqThreshold = isEarlyLight ? 22 : 32; // Early lights more sensitive
              
              // Check which frequency is strongest and show that color
              if (point.bass > freqThreshold + offset && point.bass >= point.mid && point.bass >= point.high) {
                // BASS is dominant - show RED/ORANGE
                const intensity = Math.min(100, point.bass);
                r = 255;
                g = Math.round((100 - intensity) * 1.5);
                b = 0;
                brightness = Math.round(intensity);
              } else if (point.mid > freqThreshold + offset && point.mid >= point.bass && point.mid >= point.high) {
                // MIDS are dominant - show GREEN/CYAN
                const intensity = Math.min(100, point.mid);
                r = 0;
                g = Math.round(intensity * 2.5);
                b = Math.round((100 - intensity) * 2);
                brightness = Math.round(intensity);
              } else if (point.high > freqThreshold + offset && point.high >= point.bass && point.high >= point.mid) {
                // HIGHS are dominant - show BLUE/WHITE
                const intensity = Math.min(100, point.high);
                const value = Math.round(intensity * 2.55);
                r = value;
                g = value;
                b = 255;
                brightness = Math.round(intensity);
              } else if (isEarlyLight && hasAnyAudio) {
                // Fallback for early lights: Show a dim warm white if there's any audio
                // This ensures quiet sections still have some lights active
                const intensity = Math.min(50, Math.max(point.bass, point.mid, point.high));
                const value = Math.round(intensity * 2.0);
                // Add slight color variation for variety
                const colorShift = Math.random() * 20;
                r = Math.max(0, Math.min(255, value + colorShift));
                g = Math.max(0, Math.min(255, value));
                b = Math.max(0, Math.min(255, Math.round(value * 0.9) - colorShift));
                brightness = Math.round(intensity * 0.6);
              }
            } else {
            // THEME MODE: Cycle through theme colors based on time and light
            // Each light rotates through the theme colors at different rates
            // This creates variety and color changes throughout the song
            // Add randomness to color selection for variety on regeneration
            // Safety check: if no theme colors, use default colors
            if (themeColors.length === 0) {
              // Fallback to dynamic colors if theme has no colors
              const intensity = Math.max(point.bass, point.mid, point.high);
              r = Math.min(255, Math.round(intensity * 2.55));
              g = Math.min(255, Math.round(intensity * 2.0));
              b = Math.min(255, Math.round(intensity * 1.5));
              brightness = Math.round(Math.min(100, intensity));
            } else {
              const timeStep = Math.floor(i / (15 + Math.random() * 10)); // Variable timing (15-25 points)
              const randomColorOffset = Math.floor((randomSeed + lightIndex * 13) % themeColors.length);
              const colorIndex = (lightIndex + timeStep + randomColorOffset) % themeColors.length;
              const themeColor = themeColors[colorIndex];
            
              // Add slight random variation to colors (±10) for more variety
              const colorVariation = () => Math.round((Math.random() - 0.5) * 20);
              r = Math.max(0, Math.min(255, themeColor.r + colorVariation()));
              g = Math.max(0, Math.min(255, themeColor.g + colorVariation()));
              b = Math.max(0, Math.min(255, themeColor.b + colorVariation()));
              
              // Brightness based on audio intensity
              // Early lights get minimum brightness boost for quiet sections
              const intensity = Math.max(point.bass, point.mid, point.high);
              // Early lights always have some glow if there's any audio at all
              const minBrightness = (isEarlyLight && hasAnyAudio) ? 20 : 0;
              brightness = Math.round(Math.max(minBrightness, Math.min(100, intensity)));
            }
            }
          }
          
          // Boost brightness on beats
          if (point.beat && brightness > 0) {
            brightness = Math.min(100, brightness + 15);
          }
          
          // Only create effect if there's something to show
          // Early lights get minimum brightness for quiet sections
          // Also ensure at least one light always has an effect (first light)
          const isFirstLight = lightIndex === 0;
          const shouldForceEffect = isFirstLight && (point.volume > 5 || overallEnergy > 5);
          
          if (brightness > 0 || (isEarlyLight && hasAnyAudio) || shouldForceEffect) {
            // Ensure early lights have at least dim brightness if there's any audio
            let finalBrightness = isEarlyLight && brightness === 0 && hasAnyAudio ? 15 : brightness;
            // Force first light to have at least some brightness if there's any audio
            if (shouldForceEffect && finalBrightness === 0) {
              finalBrightness = 10;
              // Set a default color if none was set
              if (r === 0 && g === 0 && b === 0) {
                r = 128;
                g = 128;
                b = 128;
              }
            }
            if (finalBrightness > 0) {
              const effectParams: Effect['parameters'] = {
                color: { r, g, b },
                brightness: finalBrightness
              };
              
              // Apply section grouping for patterns (if enabled)
              if (currentSection && sectionGrouping?.samePattern) {
                // Use consistent pattern across all lights in section
                effectParams.segmentPattern = SegmentPattern.Scroll;
                effectParams.segmentSpeed = 5;
              }
              
              // Auto-add segment patterns for strips with segments
              if ((light.type === LightType.GoveeStrip || light.type === LightType.GoveeStripWhite) && light.hasSegments) {
                if (!effectParams.segmentPattern) {
                  // Randomly choose pattern for variety (but prefer scroll)
                  const patternOptions = [
                    SegmentPattern.Scroll, 
                    SegmentPattern.Scroll, // Weight scroll more
                    SegmentPattern.Wave,
                    SegmentPattern.EveryOther,
                    SegmentPattern.PianoKeys
                  ];
                  effectParams.segmentPattern = randomChoice(patternOptions);
                  // Randomize speed slightly (3-7) for variety
                  effectParams.segmentSpeed = 3 + Math.floor(Math.random() * 5);
                }
                // Add secondary color for scroll effect - use drastically different colors
                // For scroll, we want high contrast like red/white, blue/yellow, etc.
                if (effectParams.segmentPattern === SegmentPattern.Scroll) {
                  // Create high contrast secondary color
                  // If primary is warm (red/orange), use white or cool color
                  // If primary is cool (blue/green), use white or warm color
                  const isWarm = r > g && r > b; // Red/orange dominant
                  const isCool = b > r && b > g; // Blue dominant
                  
                  let secondaryColor;
                  if (isWarm) {
                    // Warm primary -> use white or cool blue
                    secondaryColor = { r: 255, g: 255, b: 255 }; // White for high contrast
                  } else if (isCool) {
                    // Cool primary -> use white or warm red
                    secondaryColor = { r: 255, g: 255, b: 255 }; // White for high contrast
                  } else {
                    // Neutral/green -> use red or white
                    secondaryColor = { r: 255, g: 0, b: 0 }; // Red for high contrast
                  }
                  
                  effectParams.segmentColors = [
                    { r, g, b },
                    secondaryColor
                  ];
                } else {
                  // For other patterns, use slightly different shade
                  const colorOffset = 20 + Math.floor(Math.random() * 20); // 20-40 offset
                  const secondaryR = Math.max(0, Math.min(255, r + colorOffset));
                  const secondaryG = Math.max(0, Math.min(255, g + colorOffset));
                  const secondaryB = Math.max(0, Math.min(255, b + colorOffset));
                  effectParams.segmentColors = [
                    { r, g, b },
                    { r: secondaryR, g: secondaryG, b: secondaryB }
                  ];
                }
              }
              
              // Auto-add effect themes for bulbs to reduce script complexity
              if (light.type === LightType.LifxBulb || light.type === LightType.GoveeBulb) {
                // Use rainbow or colorloop for bulbs - creates dynamic effects with fewer commands
                // Add randomness to theme selection for variety
                const themeOptions = [EffectTheme.Rainbow, EffectTheme.Colorloop, EffectTheme.Scroll];
                effectParams.effectTheme = randomChoice(themeOptions);
                // Randomize speed slightly (3-7) for variety
                effectParams.effectSpeed = 3 + Math.floor(Math.random() * 5);
              }
              
              // Add pulse effect on strong beats or high intensity
              // (pulses expand to many commands, so never on rate-limited transports)
              if (spacing === 0 && point.beat && (point.volume > 60 || overallEnergy > 70)) {
                effectParams.pulseSpeed = 5;
                effectParams.pulseIntensity = Math.min(80, Math.round(overallEnergy));
                effectParams.pulseType = 'brightness';
              }
              
              this.addEffect({
                lightId: light.id,
                startTime: point.time,
                // Rate-limited lights hold this cue until their next allowed slot
                endTime: spacing > 0 ? point.time + spacing : nextPoint.time,
                type: EffectType.Color,
                parameters: effectParams
              });
              if (spacing > 0) {
                nextCueAllowed.set(light.id, point.time + spacing);
              }
            }
          }
        });

        // White strips follow beats
        whiteLights.forEach((light, index) => {
          // Volume gate for gradual white strip activation (capped)
          const baseThreshold = 50;
          const increment = 8;
          const maxThreshold = 80; // Cap so all white strips can activate
          const volumeThreshold = Math.min(baseThreshold + (index * increment), maxThreshold);
          
          // Fallback: Activate all white strips during loud sections
          if (point.volume < volumeThreshold && point.volume < 80) return;
          
          if (point.beat && point.volume > 55) {
            this.addEffect({
              lightId: light.id,
              startTime: point.time,
              endTime: point.time + 0.1,
              type: EffectType.Brightness,
              parameters: {
                brightness: 100
              }
            });
            this.addEffect({
              lightId: light.id,
              startTime: point.time + 0.1,
              endTime: nextPoint.time,
              type: EffectType.Brightness,
              parameters: {
                brightness: 50
              }
            });
          } else {
            const intensity = Math.max(point.bass, point.mid, point.high);
            if (intensity > 50) {
              this.addEffect({
                lightId: light.id,
                startTime: point.time,
                endTime: nextPoint.time,
                type: EffectType.Brightness,
                parameters: {
                  brightness: Math.round(Math.min(80, intensity))
                }
              });
            }
          }
        });

        // Sockets toggle on beats - more frequent activation with randomness
        // Each socket has a different threshold for variety
        sockets.forEach((light, socketIndex) => {
          // Calculate overall energy for this point
          const overallEnergy = (point.bass + point.mid + point.high) / 3;
          
          // Lower threshold for sockets, with randomness and per-socket variation
          const socketThreshold = 40 + (socketIndex * 5); // 40, 45, 50, etc.
          const randomBoost = Math.random() * 10; // 0-10 random boost
          const effectiveVolume = point.volume + randomBoost;
          
          // Activate on beats OR on high energy moments
          const shouldActivate = point.beat && effectiveVolume > socketThreshold;
          const shouldActivateOnEnergy = !point.beat && (point.volume > 50 || overallEnergy > 60) && 
                                         (socketIndex % 2 === 0 || Math.random() > 0.7); // Every other socket or random chance
          
          // Relays need a minimum gap between toggles; skip frames inside the gap
          const relaySpacing = cueSpacing(light);
          if (point.time < (nextCueAllowed.get(light.id) ?? 0)) return;

          if (shouldActivate || shouldActivateOnEnergy) {
            // Vary the duration slightly for variety, never shorter than the relay gap
            const onDuration = Math.max(relaySpacing, 0.15 + (Math.random() * 0.15));
            const offDuration = Math.max(relaySpacing, 0.3 + (Math.random() * 0.2));
            nextCueAllowed.set(light.id, point.time + onDuration + relaySpacing);
            
            // Turn ON for the beat/energy moment
            this.addEffect({
              lightId: light.id,
              startTime: point.time,
              endTime: point.time + onDuration,
              type: EffectType.OnOff,
              parameters: {
                state: true
              }
            });
            // Turn OFF after
            this.addEffect({
              lightId: light.id,
              startTime: point.time + onDuration,
              endTime: point.time + onDuration + offDuration,
              type: EffectType.OnOff,
              parameters: {
                state: false
              }
            });
          }
        });
      }

      // Generate global spatial effects for certain sections
      // These will replace individual effects during those periods
      if (this.sections.length > 0 && lightsStore.lights.length > 0) {
        const globalEffectTypes: GlobalEffectType[] = [
          GlobalEffectType.TopDown,
          GlobalEffectType.MiddleOut,
          GlobalEffectType.WipeLeft,
          GlobalEffectType.WipeRight,
          GlobalEffectType.CircleClockwise,
          GlobalEffectType.CircleCounterClockwise
        ];
        
        // Generate spatial effects for chorus, bridge, outro, and some verses
        // Count sections by type to cycle through effects
        let chorusCount = 0;
        let bridgeCount = 0;
        let verseCount = 0;
        
        this.sections.forEach((section, sectionIndex) => {
          const sectionDuration = section.endTime - section.startTime;
          
          // Only add spatial effects for sections longer than 2 seconds
          if (sectionDuration < 2) return;
          
          // Choose effect type based on section type
          let effectType: GlobalEffectType;
          if (section.sectionType === 'chorus') {
            // Chorus: use dramatic effects, cycle through options
            const chorusEffects: GlobalEffectType[] = [
              GlobalEffectType.TopDown, 
              GlobalEffectType.MiddleOut, 
              GlobalEffectType.CircleClockwise,
              GlobalEffectType.CircleCounterClockwise
            ];
            effectType = chorusEffects[chorusCount % chorusEffects.length];
            chorusCount++;
          } else if (section.sectionType === 'bridge') {
            // Bridge: use wipe effects
            const bridgeEffects: GlobalEffectType[] = [
              GlobalEffectType.WipeLeft, 
              GlobalEffectType.WipeRight,
              GlobalEffectType.MiddleOut
            ];
            effectType = bridgeEffects[bridgeCount % bridgeEffects.length];
            bridgeCount++;
          } else if (section.sectionType === 'outro') {
            // Outro: fade out effects
            effectType = GlobalEffectType.TopDown; // Fade from top to bottom
          } else if (section.sectionType === 'verse') {
            // Verses: add effects to every other verse (50% chance)
            if (verseCount % 2 === 0) {
              const verseEffects: GlobalEffectType[] = [
                GlobalEffectType.WipeLeft,
                GlobalEffectType.WipeRight,
                GlobalEffectType.CircleClockwise
              ];
              effectType = verseEffects[Math.floor(verseCount / 2) % verseEffects.length];
            } else {
              return; // Skip every other verse
            }
            verseCount++;
          } else {
            // Other sections (intro, unknown): add effects occasionally
            if (sectionIndex % 3 === 0) { // 33% chance
              effectType = globalEffectTypes[sectionIndex % globalEffectTypes.length];
            } else {
              return; // Skip this section
            }
          }
          
          // Determine color based on theme
          let effectColor: { r: number; g: number; b: number } | undefined;
          if (useDynamicColors) {
            // Use dynamic color based on section's average frequency
            const sectionPoints = timeline.filter(p => 
              p.time >= section.startTime && p.time <= section.endTime
            );
            if (sectionPoints.length > 0) {
              const avgBass = sectionPoints.reduce((sum, p) => sum + p.bass, 0) / sectionPoints.length;
              const avgMid = sectionPoints.reduce((sum, p) => sum + p.mid, 0) / sectionPoints.length;
              const avgHigh = sectionPoints.reduce((sum, p) => sum + p.high, 0) / sectionPoints.length;
              
              if (avgBass >= avgMid && avgBass >= avgHigh) {
                effectColor = { r: 255, g: 100, b: 0 };
              } else if (avgMid >= avgBass && avgMid >= avgHigh) {
                effectColor = { r: 0, g: 200, b: 100 };
              } else {
                effectColor = { r: 100, g: 150, b: 255 };
              }
            }
          } else if (themeColors.length > 0) {
            // Use theme color
            effectColor = themeColors[sectionIndex % themeColors.length];
          }
          
          // Create global effect
          // Use 80% of section duration for the effect (leave some time for transition)
          const effectStartTime = section.startTime + (sectionDuration * 0.1);
          const effectEndTime = section.startTime + (sectionDuration * 0.9);
          
          this.addGlobalEffect({
            startTime: effectStartTime,
            endTime: effectEndTime,
            globalEffectType: effectType,
            // Restrict rapid spatial sweeps to local LAN light types so cloud bulbs and relays stay within budget.
            affectsAllLights: false,
            lightTypeFilter: [LightType.LifxBulb, LightType.GoveeStrip, LightType.GoveeStripWhite],
            spatialParameters: {
              speed: 5 + Math.floor(Math.random() * 3), // 5-7
              fadeType: 'fade',
              color: effectColor,
              brightness: 100
            }
          });
        });
      }

      // One cue per light per analysis frame is far too many Home Assistant calls: hold each LAN cue
      // for a minimum time. Beat Blink is deliberately beat-timed on/off pairs, so it is left alone.
      if (!isBeatBlink) {
        this.effects = thinLocalEffects(this.effects, lights, EFFECT_DENSITY_MIN_HOLD[options.density ?? this.density]);
      }

      // Enforce song budgets BEFORE transport spacing so excess cloud strip scenes downgrade to local colour
      // rather than being dropped by enforceSceneEntitySpacing.
      this.effects = enforceTransportSpacing(enforceTransportBudgets(this.effects, lights, audioStore.duration), lights);

      finalize();
    },

    /**
     * Song sections for building a show. The user's edited list wins when there is one. Otherwise the Song Plan
     * builds contiguous regions from analyzer windows / loudness novelty / phrase splits.
     */
    getShowSections(duration: number, timeline: TimelinePoint[] = []): ShowSection[] {
      if (this.showSections && this.showSections.length > 0) return this.showSections.map(s => ({ ...s }));
      return this.detectedShowSections(duration, timeline);
    },

    detectedShowSections(duration: number, timeline: TimelinePoint[] = [], bpm: number = useAudioStore().bpm): ShowSection[] {
      const raw = this.sections
        .filter(s => s.endTime > s.startTime)
        .sort((a, b) => a.startTime - b.startTime)
        .map(s => ({ startTime: s.startTime, endTime: s.endTime, sectionType: s.sectionType }));
      const plan = buildSongPlan({
        timeline,
        duration,
        bpm,
        sections: raw,
        onsets: useAudioStore().analysisResult?.onsets
      });
      return toShowSections(plan);
    },

    /** The section list the user edits: the detected sections are copied in on the first edit. */
    editableShowSections(): ShowSection[] {
      if (!this.showSections || this.showSections.length === 0) {
        const audioStore = useAudioStore();
        this.showSections = this.detectedShowSections(audioStore.duration, audioStore.timeline).map(s => ({ ...s }));
      }
      return this.showSections;
    },

    /** Restore a saved show's sections (validated). Anything missing or unusable means the detected sections. */
    setShowSections(value: unknown) {
      const sections = sanitizeShowSections(value, useAudioStore().duration);
      this.showSections = sections.length > 0 ? sections : null;
      this.sectionsChangedSinceGenerate = false;
      this.sectionLayoutChanged = false;
    },

    /** Sections with the same name share one look: a renamed section joins a same-named group or starts its own. */
    groupIdForLabel(label: string, exceptIndex: number): number {
      const sections = this.editableShowSections();
      const key = label.trim().toLowerCase();
      const match = sections.find((s, i) => i !== exceptIndex && s.groupId !== undefined && (s.label ?? '').trim().toLowerCase() === key);
      if (match?.groupId !== undefined) return match.groupId;
      return sections.reduce((max, s) => Math.max(max, s.groupId ?? -1), -1) + 1;
    },

    /** Returns true when the name changed. */
    renameShowSection(index: number, label: string): boolean {
      // validate against a read-only list first: a refused edit must not copy the detected sections into the saved list
      const audioStore = useAudioStore();
      const name = label.trim().slice(0, 60);
      const current = this.getShowSections(audioStore.duration, audioStore.timeline)[index];
      if (!current || !name || name === current.label) return false;
      const section = this.editableShowSections()[index];
      if (!section) return false;
      section.groupId = this.groupIdForLabel(name, index);
      section.label = name;
      this.markSectionsChanged(true);
      return true;
    },

    setShowSectionType(index: number, sectionType: string) {
      const audioStore = useAudioStore();
      const current = this.getShowSections(audioStore.duration, audioStore.timeline)[index];
      if (!current || current.sectionType === sectionType) return;
      const section = this.editableShowSections()[index];
      if (!section) return;
      section.sectionType = sectionType;
      this.markSectionsChanged(false);
    },

    /** Remove a section; the one before it (or after, for the first) grows to cover its time. Returns an error or null. */
    deleteShowSection(index: number): string | null {
      const audioStore = useAudioStore();
      const existing = this.getShowSections(audioStore.duration, audioStore.timeline);
      if (existing.length <= 1) return 'A show needs at least one section.';
      if (!Number.isInteger(index) || index < 0 || index >= existing.length) return null;
      const sections = this.editableShowSections();
      const [removed] = sections.splice(index, 1);
      if (!removed) return null;
      if (index > 0) sections[index - 1].endTime = removed.endTime;
      else sections[0].startTime = removed.startTime;
      this.markSectionsChanged(true);
      return null;
    },

    /**
     * Insert a section from startTime to endTime. Sections it overlaps are trimmed or split around it, so the list
     * still covers the song without overlaps. Edges within half a second of an existing boundary snap to it.
     * Returns an error message (nothing added) or null.
     */
    addShowSection(startTime: number, endTime: number, sectionType: string, label: string): string | null {
      const duration = useAudioStore().duration;
      if (!Number.isFinite(startTime) || !Number.isFinite(endTime)) return 'Enter a start and an end time in seconds.';
      let start = clamp(startTime, 0, duration);
      let end = clamp(endTime, 0, duration);
      const tooShort = `A section must be at least ${MIN_SHOW_SECTION_SECONDS} s long and end after it starts.`;
      if (end - start < MIN_SHOW_SECTION_SECONDS) return tooShort;
      const snap = 0.5;
      const edges = [0, duration, ...this.getShowSections(duration, useAudioStore().timeline).flatMap(s => [s.startTime, s.endTime])];
      for (const edge of edges) {
        if (Math.abs(edge - start) < snap) start = edge;
        if (Math.abs(edge - end) < snap) end = edge;
      }
      if (end - start < MIN_SHOW_SECTION_SECONDS) return `${tooShort} (Its edges snapped to section boundaries within ${snap} s.)`;
      const sections = this.editableShowSections();
      const name = label.trim().slice(0, 60) || 'New section';
      const pieces: ShowSection[] = [];
      for (const s of sections) {
        if (s.endTime <= start || s.startTime >= end) {
          pieces.push(s);
          continue;
        }
        if (start - s.startTime > 0.001) pieces.push({ ...s, endTime: start });
        if (s.endTime - end > 0.001) pieces.push({ ...s, startTime: end });
      }
      pieces.push({ startTime: start, endTime: end, sectionType, label: name, groupId: this.groupIdForLabel(name, -1) });
      this.showSections = pieces.sort((a, b) => a.startTime - b.startTime);
      this.markSectionsChanged(true);
      return null;
    },

    /** Drop the user's edits and go back to the detected sections. */
    resetShowSections() {
      if (!this.showSections) return;
      this.showSections = null;
      this.clearShowMoments();
      this.markSectionsChanged(true);
    },

    markSectionsChanged(layout: boolean) {
      this.sectionsChangedSinceGenerate = true;
      if (layout) this.sectionLayoutChanged = true;
    },

    /**
     * One cue per light per section using device firmware effects:
     * Govee scenes or music modes, LIFX colorloop/pulse (morph/flame only on matrix bulbs).
     */
    generateNativeSectionEffects(
      theme: ColorTheme,
      lights: Light[],
      duration: number,
      bpm: number,
      timeline: TimelinePoint[]
    ) {
      const isVisualizer = theme.name === MUSIC_VISUALIZER_THEME;
      const sections = this.getShowSections(duration, timeline);
      const energies = sections.map(s =>
        averageEnergy(timeline.filter(p => p.time >= s.startTime && p.time < s.endTime))
      );
      const medianEnergy = [...energies].sort((a, b) => a - b)[Math.floor(energies.length / 2)] ?? 0;
      const beatPeriod = bpm > 0 ? 60 / bpm : 0.5;
      const themeColors = theme.colors.length > 0 ? theme.colors : [{ r: 255, g: 255, b: 255 }];
      const clampPeriod = (seconds: number, min: number) =>
        Math.round(Math.min(10, Math.max(min, seconds)) * 1000) / 1000;
      const accentSeconds = lifxAccentSeconds(beatPeriod);

      /**
       * A LIFX pulse is an accent at the start of a loud section (at most max(1 s, one bar)), then a plain colour
       * holds for the rest. A quiet section, or one shorter than the accent plus two beats, gets the plain colour only:
       * a section-long pulse flashes the bulb non-stop.
       */
      const addLifxPulseThenHold = (
        base: { lightId: string; startTime: number; endTime: number },
        color: { r: number; g: number; b: number },
        brightness: number,
        loud: boolean,
        mode: 'blink' | 'breathe'
      ) => {
        if (!loud || base.endTime - base.startTime < accentSeconds + 2 * beatPeriod) {
          this.addEffect({ ...base, type: EffectType.Color, parameters: { color, brightness } });
          return;
        }
        const holdStart = Math.round((base.startTime + accentSeconds) * 1000) / 1000;
        const period = clampPeriod(beatPeriod, 0.1);
        this.addEffect({
          ...base,
          endTime: holdStart,
          type: EffectType.Color,
          parameters: {
            color,
            brightness,
            lifxEffect: 'pulse',
            lifxMode: mode,
            lifxPeriod: period,
            lifxCycles: Math.max(1, Math.floor((accentSeconds + 1e-6) / period))
          }
        });
        this.addEffect({ ...base, startTime: holdStart, type: EffectType.Color, parameters: { color, brightness } });
      };

      sections.forEach((section, index) => {
        const { startTime, endTime } = section;
        const sectionDuration = endTime - startTime;
        if (sectionDuration <= 0) return;
        const loud = section.sectionType === 'chorus' || energies[index] >= medianEnergy;
        const color = themeColors[index % themeColors.length];

        lights.forEach((light, lightIndex) => {
          const base = { lightId: light.id, startTime, endTime };
          const rotation = index + lightIndex;

          switch (light.type) {
            case LightType.GoveeStrip:
            case LightType.GoveeBulb: {
              if (isVisualizer) {
                const preferred = loud ? ['Energic', 'Spectrum', 'Hopping'] : ['Rhythm', 'Rolling', 'Luminous'];
                this.addEffect({
                  ...base,
                  type: EffectType.Color,
                  parameters: {
                    color,
                    brightness: loud ? 100 : 70,
                    goveeMusicMode: pickFromCatalog(light.supportedMusicModes, preferred, GOVEE_MUSIC_MODE_PRESETS, rotation)
                  }
                });
              } else {
                this.addEffect({
                  ...base,
                  type: EffectType.Color,
                  parameters: {
                    color,
                    brightness: loud ? 100 : 75,
                    nativeEffectName: pickFromCatalog(light.supportedEffects, HOLIDAY_SCENE_ROTATION, GOVEE_SCENE_PRESETS, rotation)
                  }
                });
              }
              break;
            }
            case LightType.LifxBulb: {
              if (isVisualizer) {
                addLifxPulseThenHold(base, color, loud ? 100 : 70, loud, 'blink');
              } else {
                const pool = lifxHolidayRotation(light);
                const lifxEffect = pool[rotation % pool.length];
                if (lifxEffect === 'morph' || lifxEffect === 'flame') {
                  this.addEffect({
                    ...base,
                    type: EffectType.Color,
                    parameters: {
                      color,
                      brightness: loud ? 100 : 80,
                      lifxEffect,
                      lifxPeriod: Math.max(1, Math.min(25, Math.round(beatPeriod * 8)))
                    }
                  });
                } else if (lifxEffect === 'pulse') {
                  addLifxPulseThenHold(base, color, loud ? 100 : 80, loud, 'breathe');
                } else {
                  this.addEffect({
                    ...base,
                    type: EffectType.Color,
                    parameters: {
                      color,
                      brightness: loud ? 100 : 80,
                      lifxEffect,
                      lifxPeriod: clampPeriod(beatPeriod * 8, 1)
                    }
                  });
                }
              }
              break;
            }
            case LightType.GoveeStripWhite:
              this.addEffect({ ...base, type: EffectType.Brightness, parameters: { brightness: loud ? 100 : 50 } });
              break;
            case LightType.GeenioSocket:
              this.addEffect({ ...base, type: EffectType.OnOff, parameters: { state: loud } });
              break;
          }
        });
      });
    },
    
    setTheme(theme: ColorTheme) {
      this.selectedTheme = theme;
    },

    setCurrentTime(time: number) {
      this.currentTime = time;
    },

    setPlaying(playing: boolean) {
      this.isPlaying = playing;
    },

    /** Ask the preview player to play just this stretch of the song. */
    requestSectionPreview(startTime: number, endTime: number) {
      this.sectionPreview = { startTime, endTime, requestId: ++sectionPreviewRequestId };
    },

    /** Stop a running section preview (or acknowledge that it has ended). */
    stopSectionPreview() {
      this.sectionPreview = null;
    },

    setSections(sections: Section[]) {
      this.sectionPreview = null; // the previewed range may no longer exist
      this.sections = sections;
      // Initialize grouping settings for new sections
      sections.forEach(section => {
        if (!this.sectionGrouping.has(section.id)) {
          this.sectionGrouping.set(section.id, { sameColor: false, samePattern: false });
        }
      });
    },

    addSection(section: Omit<Section, 'id'>) {
      const newSection: Section = {
        ...section,
        id: `section_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`
      };
      this.sections.push(newSection);
      this.sections.sort((a, b) => a.startTime - b.startTime);
      this.sectionGrouping.set(newSection.id, { sameColor: false, samePattern: false });
      return newSection;
    },

    updateSection(sectionId: string, updates: Partial<Section>) {
      const index = this.sections.findIndex(s => s.id === sectionId);
      if (index !== -1) {
        this.sections[index] = { ...this.sections[index], ...updates };
        this.sections.sort((a, b) => a.startTime - b.startTime);
      }
    },

    deleteSection(sectionId: string) {
      this.sections = this.sections.filter(s => s.id !== sectionId);
      this.sectionGrouping.delete(sectionId);
    },

    setSectionGrouping(sectionId: string, grouping: SectionGrouping) {
      this.sectionGrouping.set(sectionId, grouping);
    },

    getSectionAtTime(time: number): Section | null {
      return this.sections.find(s => s.startTime <= time && s.endTime >= time) || null;
    },

    getGroupingForSection(sectionId: string): SectionGrouping {
      return this.sectionGrouping.get(sectionId) || { sameColor: false, samePattern: false };
    }
  }
});

