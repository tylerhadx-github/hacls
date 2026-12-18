<template>
  <div class="effect-mapper-container">
    <ShowAssistant v-if="SESSION_MODE" />
    <div class="card">
      <h2>Preview Your Light Show</h2>
      <p class="description">
        See how your lights will perform during the show. The visualization below shows your light layout
        with real-time effects.
      </p>

      <div class="view-toggle" role="tablist" aria-label="Preview view">
        <button
          role="tab"
          :class="{ active: viewMode === '3d' }"
          :aria-selected="viewMode === '3d'"
          @click="viewMode = '3d'"
        >
          🏠 3D House Preview
        </button>
        <button
          role="tab"
          :class="{ active: viewMode === '2d' }"
          :aria-selected="viewMode === '2d'"
          @click="viewMode = '2d'"
        >
          📐 2D Canvas Preview
        </button>
      </div>

      <div class="preview-section">
        <div v-if="viewMode === '3d'" class="preview-3d">
          <HaLiveToggle :lights="lightsStore.lights" :active="active" @update:states="liveStates3d = $event" />
          <HousePreview3D
            :lights="lightsStore.lights"
            :light-states="liveStates3d ?? states3d"
            height="520px"
            @adjust-light="lightsStore.adjustLight3d($event.lightId, $event)"
            @asset-removed="lightsStore.resetLightsForAnchor($event)"
          />
          <p v-if="lightsStore.lights.length === 0" class="preview-note">
            No lights configured. Go back to Step 2 to add lights.
          </p>
          <p v-else-if="timelineStore.showEffects.length === 0 && timelineStore.globalEffects.length === 0" class="preview-note">
            No effects generated. Go back to Step 3 and click "Auto-Generate".
          </p>
        </div>
        <canvas
          v-else
          ref="previewCanvas"
          class="preview-canvas"
        ></canvas>
        
        <div v-if="activeSceneCues.length > 0" class="scene-badges" data-testid="scene-badges" role="status">
          <span
            v-for="cue in activeSceneCues"
            :key="cue.lightId"
            class="scene-badge"
            :title="`${cue.light} runs the scene ${cue.scene} on ${cue.via}`"
          >🎬 SCENE · {{ cue.light }}: {{ cue.scene }}</span>
          <small>Scene colours are not known here: these strips show a neutral shimmer in the cue colour, not the real scene.</small>
        </div>

        <div v-if="pulseBadge" class="scene-badges" data-testid="pulse-badge" role="status">
          <span class="scene-badge pulse-badge" :class="{ flashing: pulseBadge.flashing > 0 }">
            ⚡ PULSE · {{ pulseBadge.flashing > 0 ? `${pulseBadge.flashing} of ${pulseBadge.lights} lights flashing` : `${pulseBadge.lights} lights at rest` }}
          </span>
          <small>Pulse cues play as short flashes in the section colour. Real timing depends on each light's measured latency (about 50 ms is typical).</small>
        </div>

        <div v-if="darkRestCount > 0" class="scene-badges" data-testid="rest-badge" role="status">
          <span class="scene-badge rest-badge">
            🌙 REST · {{ darkRestCount }} light{{ darkRestCount === 1 ? '' : 's' }} dark
          </span>
          <small>Dark rest cues turn these lights off so bursts and phrases stand out.</small>
        </div>

        <!-- Hidden audio element for playback -->
        <audio
          ref="audioElement"
          :src="audioStore.audioUrl || ''"
          @timeupdate="onAudioTimeUpdate"
          @ended="onAudioEnded"
        ></audio>

        <div class="preview-controls">
          <button @click="togglePreview" class="control-button">
            {{ isPlaying ? '⏸️ Pause' : '▶️ Play Preview' }}
          </button>
          <button
            v-if="timelineStore.sectionPreview"
            class="control-button"
            title="Stop the section preview"
            @click="timelineStore.stopSectionPreview()"
          >
            ⏹ Stop section ({{ formatTime(timelineStore.sectionPreview.startTime) }}-{{ formatTime(timelineStore.sectionPreview.endTime) }})
          </button>
          <div class="time-control">
            <span class="time-label">{{ formatTime(currentTime) }}</span>
            <input
              type="range"
              :min="0"
              :max="audioStore.duration"
              :step="0.1"
              v-model.number="currentTime"
              @input="onSliderInput"
              class="time-slider"
            />
            <span class="time-label">{{ formatTime(audioStore.duration) }}</span>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, shallowRef, onMounted, onUnmounted, nextTick, watch, defineAsyncComponent } from 'vue';
import HaLiveToggle from './HaLiveToggle.vue';
import ShowAssistant from './ShowAssistant.vue';
import { SESSION_MODE } from '../services/haSessionApi';
import { useAudioStore } from '../stores/audioStore';
import { useLightsStore } from '../stores/lightsStore';
import { useTimelineStore } from '../stores/timelineStore';
import type { Effect, GlobalEffect, Light, TimelinePoint } from '../types/models';
import { LightType, SegmentPattern, GlobalEffectType } from '../types/models';
import { calculateSpatialProgress } from '../services/spatialCalculator';
import { hasSceneEntity, isSceneCueParameters } from '../services/stripScenes';
import { isDarkRestCue } from '../services/planShow';
import { isInShow } from '../services/lightsInShow';
import { drawNotInShowLight, notInShowLabelBlock } from '../services/notInShowDraw';
import { drawLabelBlocks, layoutLabelBlocks, type LabelBlock } from '../services/labelLayout';
import { getSegmentCount3d, resolveLightPlacements, type Light3dStates } from '../services/houseAnchors3d';

// Loaded on demand so three.js (separate vendor chunk) is fetched only when the 3D view mounts.
const HousePreview3D = defineAsyncComponent(() => import('./HousePreview3D.vue'));

withDefaults(
  defineProps<{
    /** False while this step is hidden, so the Live toggle stops polling. */
    active?: boolean;
  }>(),
  { active: true }
);

type RGB = { r: number; g: number; b: number };

const audioStore = useAudioStore();
const lightsStore = useLightsStore();
const timelineStore = useTimelineStore();

const viewMode = ref<'3d' | '2d'>('3d');
const states3d = ref<Light3dStates>({});
// Real Home Assistant state from the Live toggle; null shows the designed states instead.
const liveStates3d = shallowRef<Light3dStates | null>(null);

const previewCanvas = ref<HTMLCanvasElement | null>(null);
const ctx = ref<CanvasRenderingContext2D | null>(null);
const audioElement = ref<HTMLAudioElement | null>(null);
const isPlaying = ref(false);
const currentTime = ref(0);
const animationFrameId = ref<number | null>(null);

const HOLIDAY_PALETTE: RGB[] = [
  { r: 255, g: 0, b: 0 },
  { r: 0, g: 200, b: 60 },
  { r: 255, g: 255, b: 255 },
  { r: 255, g: 180, b: 40 }
];

const SCENE_PALETTES: Array<{ match: RegExp; palette: RGB[] }> = [
  { match: /aurora|northern/i, palette: [{ r: 0, g: 255, b: 140 }, { r: 0, g: 160, b: 255 }, { r: 140, g: 0, b: 255 }] },
  { match: /firework|party|celebrat/i, palette: [{ r: 255, g: 40, b: 40 }, { r: 255, g: 220, b: 0 }, { r: 40, g: 120, b: 255 }, { r: 255, g: 255, b: 255 }] },
  { match: /snow|ice|frost|winter/i, palette: [{ r: 200, g: 230, b: 255 }, { r: 255, g: 255, b: 255 }, { r: 120, g: 180, b: 255 }] },
  { match: /rainbow|colorful|dream/i, palette: [{ r: 255, g: 0, b: 0 }, { r: 255, g: 160, b: 0 }, { r: 255, g: 255, b: 0 }, { r: 0, g: 255, b: 0 }, { r: 0, g: 120, b: 255 }, { r: 160, g: 0, b: 255 }] },
  { match: /candle|fire|flame|cozy|warm/i, palette: [{ r: 255, g: 120, b: 20 }, { r: 255, g: 60, b: 0 }, { r: 255, g: 190, b: 80 }] }
];

const clamp01 = (value: number) => Math.max(0, Math.min(1, value));

const scaleColor = (color: RGB, factor: number): RGB => ({
  r: Math.round(color.r * clamp01(factor)),
  g: Math.round(color.g * clamp01(factor)),
  b: Math.round(color.b * clamp01(factor))
});

const mixColor = (a: RGB, b: RGB, t: number): RGB => ({
  r: Math.round(a.r + (b.r - a.r) * t),
  g: Math.round(a.g + (b.g - a.g) * t),
  b: Math.round(a.b + (b.b - a.b) * t)
});

const hueToRgb = (hue: number): RGB => {
  const h = ((hue % 360) + 360) % 360 / 60;
  const x = 1 - Math.abs((h % 2) - 1);
  const [r, g, b] =
    h < 1 ? [1, x, 0] : h < 2 ? [x, 1, 0] : h < 3 ? [0, 1, x] : h < 4 ? [0, x, 1] : h < 5 ? [x, 0, 1] : [1, 0, x];
  return { r: Math.round(r * 255), g: Math.round(g * 255), b: Math.round(b * 255) };
};

const rgbToHue = ({ r, g, b }: RGB): number => {
  const max = Math.max(r, g, b);
  const delta = max - Math.min(r, g, b);
  if (delta === 0) return 0;
  const h = max === r ? ((g - b) / delta) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
  return h * 60;
};

const samplePalette = (palette: RGB[], position: number): RGB => {
  const wrapped = ((position % palette.length) + palette.length) % palette.length;
  const index = Math.floor(wrapped);
  return mixColor(palette[index], palette[(index + 1) % palette.length], wrapped - index);
};

const findTimelinePoint = (timeline: TimelinePoint[], time: number): TimelinePoint | null => {
  if (timeline.length === 0) return null;
  let lo = 0;
  let hi = timeline.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (timeline[mid].time < time) lo = mid + 1;
    else hi = mid;
  }
  return timeline[lo];
};

const hasNativePreview = (effect: Effect): boolean =>
  !!(effect.parameters.lifxEffect || effect.parameters.goveeMusicMode || effect.parameters.nativeEffectName);

/** A device scene on an LED strip: previewed honestly (neutral shimmer, labelled), since its colours are not known here. */
const isStripSceneCue = (effect: Effect): boolean => {
  const light = lightsStore.getLightById(effect.lightId);
  return !!light && light.type === LightType.GoveeStrip && isSceneCueParameters(effect.parameters);
};

/** Strips running a scene right now, for the "scene" badges under the preview. */
const activeSceneCues = computed(() => {
  const cues: Array<{ lightId: string; light: string; scene: string; via: string }> = [];
  for (const effect of timelineStore.effectsAtTime(currentTime.value)) {
    if (!isStripSceneCue(effect) || cues.some(cue => cue.lightId === effect.lightId)) continue;
    const light = lightsStore.getLightById(effect.lightId);
    if (!light) continue;
    cues.push({
      lightId: light.id,
      light: light.name,
      scene: effect.parameters.nativeEffectName ?? '',
      via: hasSceneEntity(light) ? `${light.sceneEntityId}, Govee cloud` : light.entityId
    });
  }
  return cues;
});

/** Pulse Lock cues active right now (flash = the bright cue on a note, otherwise the resting level), for the pulse badge. */
const pulseBadge = computed(() => {
  const active = timelineStore.effectsAtTime(currentTime.value).filter(effect => effect.parameters.pulseLock);
  if (active.length === 0) return null;
  const lights = new Set(active.map(effect => effect.lightId));
  const flashing = new Set(active.filter(effect => effect.parameters.pulseFlash).map(effect => effect.lightId));
  return { lights: lights.size, flashing: flashing.size };
});

/** Non-switch lights currently in a dark rest cue at `currentTime`, for the honest rest badge. */
const darkRestCount = computed(() => {
  const byId = new Map(lightsStore.lights.map(l => [l.id, l]));
  const resting = new Set<string>();
  for (const effect of timelineStore.effectsAtTime(currentTime.value)) {
    if (effect.endTime <= currentTime.value && effect.startTime < currentTime.value) continue;
    const light = byId.get(effect.lightId);
    if (light && isDarkRestCue(effect, light)) resting.add(light.id);
  }
  return resting.size;
});

/**
 * Approximates a firmware-native effect (LIFX pulse/colorloop/morph/flame, Govee scene or
 * music mode) for the preview. `phase` (0-1) offsets strip segments so they animate independently.
 * Returns the final color with brightness applied.
 */
const getNativeFrame = (effect: Effect, time: number, phase: number): RGB => {
  const params = effect.parameters;
  const base: RGB = params.color ?? { r: 255, g: 255, b: 255 };
  const level = (params.brightness ?? 100) / 100;
  const elapsed = Math.max(0, time - effect.startTime);

  if (params.lifxEffect) {
    const period = Math.max(0.1, params.lifxPeriod ?? (params.lifxEffect === 'pulse' ? 0.5 : 3));
    const cycle = (elapsed / period) % 1;
    switch (params.lifxEffect) {
      case 'pulse': {
        const mode = params.lifxMode ?? 'strobe';
        if (mode === 'breathe') return scaleColor(base, level * (0.5 - 0.5 * Math.cos(cycle * Math.PI * 2)));
        if (mode === 'ping') return scaleColor(base, level * Math.max(0.15, 1 - cycle * 3));
        return scaleColor(base, cycle < 0.5 ? level : 0);
      }
      case 'colorloop':
        // The export sends `change: 30`: the bulb moves 30 hue degrees per period, not a full wheel
        return scaleColor(hueToRgb(rgbToHue(base) + (elapsed / period) * 30 + phase * 120), level);
      case 'morph':
        return scaleColor(samplePalette([base, ...HOLIDAY_PALETTE], elapsed / period + phase * 2), level);
      case 'flame': {
        const flicker = 0.65 + 0.2 * Math.sin(time * 13 + phase * 7) + 0.15 * Math.sin(time * 29 + phase * 3);
        return scaleColor(mixColor({ r: 255, g: 50, b: 0 }, { r: 255, g: 170, b: 40 }, flicker), level * flicker);
      }
    }
  }

  if (params.goveeMusicMode) {
    const point = findTimelinePoint(audioStore.timeline, time);
    // TimelinePoint bands are 0..100
    const bass = point ? clamp01(point.bass / 100) : 0.5;
    const mid = point ? clamp01(point.mid / 100) : 0.5;
    const high = point ? clamp01(point.high / 100) : 0.5;
    const volume = point ? clamp01(point.volume / 100) : 0.5;
    const band = phase < 1 / 3 ? bass : phase < 2 / 3 ? mid : high;
    const hue = (mid * 120 + high * 240) / Math.max(0.01, bass + mid + high) + elapsed * 20;
    const sparkle = point?.beat ? 1 : 0.35 + 0.65 * clamp01(band);
    return scaleColor(hueToRgb(hue + phase * 90), level * clamp01(0.25 + volume) * sparkle);
  }

  if (isStripSceneCue(effect)) {
    // A strip scene brings its own colours and the designer does not know them: a neutral shimmer in the cue's
    // palette colour, with the scene named in the label and the "scene" badge. Never a guessed palette.
    const shimmer = 0.8 + 0.2 * Math.sin(time * 2.5 + phase * 6);
    return scaleColor(base, level * shimmer);
  }

  if (params.nativeEffectName) {
    const name = params.nativeEffectName;
    const palette = SCENE_PALETTES.find(entry => entry.match.test(name))?.palette ?? HOLIDAY_PALETTE;
    const shimmer = 0.75 + 0.25 * Math.sin(time * 6 + phase * 11);
    return scaleColor(samplePalette(palette, elapsed * 0.4 + phase * palette.length), level * shimmer);
  }

  return scaleColor(base, level);
};

const formatTime = (seconds: number): string => {
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${secs.toString().padStart(2, '0')}`;
};

const isStripType = (type: LightType): boolean => {
  return type === LightType.GoveeStrip || type === LightType.GoveeStripWhite;
};

const getSegmentColor = (
  segmentIndex: number,
  totalSegments: number,
  pattern: SegmentPattern | undefined,
  primaryColor: { r: number; g: number; b: number },
  secondaryColor: { r: number; g: number; b: number } | undefined,
  currentTime: number,
  speed: number = 5
): { r: number; g: number; b: number } => {
  if (!pattern || pattern === SegmentPattern.None) {
    return primaryColor;
  }

  switch (pattern) {
    case SegmentPattern.EveryOther:
      return segmentIndex % 2 === 0 ? primaryColor : (secondaryColor || primaryColor);
    
    case SegmentPattern.Scroll: {
      // Scroll pattern: A band of primary color that travels across all segments
      // The band should complete a full cycle across the strip during the effect duration
      // Speed 1-10 controls how many cycles per second (higher = faster)
      
      // Calculate how many segments the band should span (3-5 segments for visibility)
      const bandWidth = Math.max(3, Math.floor(totalSegments / 4));
      
      // Calculate scroll position - this should complete full cycles
      // Use modulo to wrap around, creating continuous scrolling
      const cyclesPerSecond = speed * 0.3; // Adjustable scroll speed
      const scrollProgress = (currentTime * cyclesPerSecond) % 1; // 0 to 1 for one cycle
      const scrollPosition = scrollProgress * (totalSegments + bandWidth); // Position along strip
      
      // Calculate which segments should show primary color (the band)
      const bandStart = Math.floor(scrollPosition - bandWidth / 2);
      const bandEnd = bandStart + bandWidth;
      
      // Check if this segment is within the scrolling band
      const isInBand = segmentIndex >= bandStart && segmentIndex < bandEnd;
      
      // Handle wrapping around the strip
      const wrappedInBand = 
        (segmentIndex + totalSegments >= bandStart && segmentIndex + totalSegments < bandEnd) ||
        (segmentIndex - totalSegments >= bandStart && segmentIndex - totalSegments < bandEnd);
      
      if (isInBand || wrappedInBand) {
        // Calculate fade at edges of band for smoother appearance
        const distanceFromCenter = Math.abs(segmentIndex - (bandStart + bandWidth / 2));
        const fadeFactor = Math.max(0, 1 - (distanceFromCenter / (bandWidth / 2)));
        
        // Use primary color with fade at edges
        return {
          r: Math.round(primaryColor.r * fadeFactor),
          g: Math.round(primaryColor.g * fadeFactor),
          b: Math.round(primaryColor.b * fadeFactor)
        };
      } else {
        // Use secondary color (background) or off
        return secondaryColor || { r: 0, g: 0, b: 0 };
      }
    }
    
    case SegmentPattern.Strobe: {
      // Flash on/off based on time and speed
      const strobeCycle = (currentTime * speed) % 2;
      return strobeCycle < 1 ? primaryColor : { r: 0, g: 0, b: 0 };
    }
    
    case SegmentPattern.Wave: {
      // Create a wave pattern that moves along the strip
      const waveOffset = (currentTime * speed) % (Math.PI * 2);
      const wavePos = (segmentIndex / totalSegments) * Math.PI * 2 + waveOffset;
      const waveValue = (Math.sin(wavePos) + 1) / 2; // 0 to 1
      
      // Interpolate between primary and secondary color
      const sec = secondaryColor || { r: 0, g: 0, b: 0 };
      return {
        r: Math.round(primaryColor.r * waveValue + sec.r * (1 - waveValue)),
        g: Math.round(primaryColor.g * waveValue + sec.g * (1 - waveValue)),
        b: Math.round(primaryColor.b * waveValue + sec.b * (1 - waveValue))
      };
    }
    
    case SegmentPattern.PianoKeys: {
      // Piano keys effect: segments light up like piano keys being pressed
      // Each "key press" lights up a segment and fades out
      // Speed controls how fast keys are "pressed"
      const keyPressRate = speed * 0.3; // keys per second
      const fadeDuration = 0.5; // seconds for key to fade out
      
      // Calculate which keys are currently "pressed" (active)
      // Keys are pressed in sequence, wrapping around
      const currentKeyIndex = Math.floor((currentTime * keyPressRate) % totalSegments);
      const previousKeyIndex = (currentKeyIndex - 1 + totalSegments) % totalSegments;
      
      // Check if this segment is the current key being pressed
      if (segmentIndex === currentKeyIndex) {
        // Full brightness for newly pressed key
        return primaryColor;
      } else if (segmentIndex === previousKeyIndex) {
        // Previous key fading out
        const timeSincePress = (currentTime * keyPressRate) % 1;
        const fadeFactor = Math.max(0, 1 - (timeSincePress / fadeDuration));
        return {
          r: Math.round(primaryColor.r * fadeFactor),
          g: Math.round(primaryColor.g * fadeFactor),
          b: Math.round(primaryColor.b * fadeFactor)
        };
      } else {
        // Key not pressed - use secondary color (like white keys) or off
        return secondaryColor || { r: 50, g: 50, b: 50 }; // Dim background
      }
    }
    
    default:
      return primaryColor;
  }
};

let initAttempts = 0;
const MAX_INIT_ATTEMPTS = 10;

const initCanvas = () => {
  if (viewMode.value === '3d') return; // 2D canvas is not mounted in 3D mode
  if (!previewCanvas.value) {
    console.log('Preview canvas not ready');
    return;
  }
  
  const dpr = window.devicePixelRatio || 1;
  const rect = previewCanvas.value.getBoundingClientRect();
  
  console.log('Initializing preview canvas:', rect.width, 'x', rect.height);
  console.log('Number of lights:', lightsStore.lights.length);
  console.log('Number of effects:', timelineStore.effects.length);
  
  if (rect.width === 0 || rect.height === 0) {
    initAttempts++;
    if (initAttempts < MAX_INIT_ATTEMPTS) {
      console.warn(`Canvas has zero size, retrying... (attempt ${initAttempts}/${MAX_INIT_ATTEMPTS})`);
      setTimeout(initCanvas, 200);
    } else {
      console.warn('Canvas initialization failed after max attempts. Component may be hidden (v-show).');
      initAttempts = 0; // Reset for next time
    }
    return;
  }
  
  // Reset attempts on success
  initAttempts = 0;
  
  previewCanvas.value.width = rect.width * dpr;
  previewCanvas.value.height = rect.height * dpr;
  
  ctx.value = previewCanvas.value.getContext('2d');
  if (!ctx.value) {
    console.log('Canvas context not available, canvas may be hidden. Retrying...');
    // Retry after a short delay - canvas might be hidden with v-show
    setTimeout(() => {
      initCanvas();
    }, 100);
    return;
  }
  
  ctx.value.scale(dpr, dpr);
  
  drawPreview();
};

/** Neutral warm white used to draw an "on" switch (switches have no colour). */
const SWITCH_ON_COLOR: RGB = { r: 255, g: 244, b: 214 };

/** Whether one cue leaves a switch on: on_off gives its state, colour/brightness give brightness > 0, any other type is on. */
const switchCueIsOn = (effect: Effect): boolean => {
  if (effect.type === 'on_off') return effect.parameters.state ?? true;
  if (effect.type === 'color' || effect.type === 'brightness') return (effect.parameters.brightness ?? 100) > 0;
  return true;
};

/** Per-switch cues sorted by start time (stable, so the later-listed cue wins ties), rebuilt only when effects change. */
const switchCuesByLight = computed(() => {
  const switchIds = new Set(lightsStore.lights.filter(l => l.type === LightType.GeenioSocket).map(l => l.id));
  const byLight = new Map<string, Effect[]>();
  for (const effect of timelineStore.showEffects) {
    if (!switchIds.has(effect.lightId)) continue;
    const list = byLight.get(effect.lightId);
    if (list) list.push(effect);
    else byLight.set(effect.lightId, [effect]);
  }
  byLight.forEach(list => list.sort((a, b) => a.startTime - b.startTime));
  return byLight;
});

/** State of the latest cue that started at or before `time`; off before the first cue. */
const switchStateFromCues = (lightId: string, time: number): boolean => {
  const cues = switchCuesByLight.value.get(lightId);
  if (!cues) return false;
  let lo = 0;
  let hi = cues.length; // first index with startTime > time
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].startTime <= time) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 ? switchCueIsOn(cues[lo - 1]) : false;
};

interface LightFrame {
  color: RGB;
  brightness: number;
  isOn: boolean;
  isDarkRest: boolean;
  /** True when an effect or an affecting global effect is active for this light at the current time. */
  hasActiveEffect: boolean;
  nativeEffect: Effect | undefined;
  finalR: number;
  finalG: number;
  finalB: number;
  isStrip: boolean;
  segmentPattern: SegmentPattern | undefined;
  segmentSpeed: number;
  secondaryColor: RGB | undefined;
}

/** Resolve what one light is doing at `currentTime` (shared by the 2D canvas and the 3D house). */
const computeLightFrame = (light: Light, activeEffects: Effect[], activeGlobalEffects: GlobalEffect[]): LightFrame => {
    let color = { r: 128, g: 128, b: 128 };
    let brightness = 50;
    let isOn = true;
    // Smart plugs are on/off only; set from the spatial level in the global-effect branch below.
    const isSwitch = light.type === LightType.GeenioSocket;
    let switchSpatialOn = false;
    let switchSpatialAffected = false;
    
    // Get effects for this light (at an exact cue boundary, prefer the cue that is starting rather than ending)
    const rawEffects = activeEffects.filter(e => e.lightId === light.id);
    const nonEnding = rawEffects.filter(e => e.endTime > currentTime.value);
    const effects = (nonEnding.length > 0 ? nonEnding : rawEffects).sort((a, b) => a.startTime - b.startTime);
    let nativeEffect: Effect | undefined;
    let isDarkRest = false;
    
    // Check if there's an active global effect
    if (activeGlobalEffects.length > 0) {
      const globalEffect = activeGlobalEffects[0]; // Use first active global effect
      
      // Check if this light is affected
      let isAffected = globalEffect.affectsAllLights;
      if (!isAffected && globalEffect.lightTypeFilter) {
        isAffected = globalEffect.lightTypeFilter.includes(light.type);
      }
      
      if (isAffected) {
        // Calculate spatial progress for this light
        const effectDuration = globalEffect.endTime - globalEffect.startTime;
        const elapsed = currentTime.value - globalEffect.startTime;
        const overallProgress = Math.max(0, Math.min(1, elapsed / effectDuration));
        
        const spatialProgress = calculateSpatialProgress(
          light,
          lightsStore.lights,
          lightsStore.canvasSize,
          globalEffect.globalEffectType,
          overallProgress
        );
        
        // Apply spatial effect based on progress
        const effectColor = globalEffect.spatialParameters.color || { r: 255, g: 255, b: 255 };
        const effectBrightness = globalEffect.spatialParameters.brightness || 100;
        
        // Top Down fades lights OFF from top to bottom (same as crossDeviceEffectGenerator);
        // every other spatial effect turns lights ON as the wave reaches them.
        const level = globalEffect.globalEffectType === GlobalEffectType.TopDown
          ? 1 - spatialProgress
          : spatialProgress;
        if (globalEffect.spatialParameters.fadeType === 'instant') {
          brightness = level > 0.5 ? effectBrightness : 0;
        } else if (globalEffect.spatialParameters.fadeType === 'wave') {
          // Wave: sine wave based on progress
          brightness = effectBrightness * (0.5 + 0.5 * Math.sin(level * Math.PI * 2));
        } else {
          brightness = effectBrightness * level;
        }
        
        color = effectColor;
        isOn = brightness > 0;
        switchSpatialAffected = true;
        switchSpatialOn = globalEffect.spatialParameters.fadeType === 'instant' ? level > 0.5 : level > 0;
      } else {
        // Light not affected by global effect, keep it dim/off
        brightness = 0;
        isOn = false;
      }
    } else {
      // No global effect, use regular effects
      // Check for pulse and beat-blink effects
      const pulseEffect = effects.find(e => e.parameters.pulseSpeed || e.parameters.pulseIntensity);
      const beatBlinkEffect = effects.find(e => e.parameters.beatBlinkEnabled);
      
      // Apply effects (in startTime order so the latest cue wins)
      effects.forEach(effect => {
        if (isDarkRestCue(effect, light)) {
          isOn = false;
          brightness = 0;
          color = { r: 0, g: 0, b: 0 };
          isDarkRest = true;
        } else if (effect.type === 'color' && effect.parameters.color) {
          isOn = true;
          isDarkRest = false;
          color = effect.parameters.color;
          if (effect.parameters.brightness !== undefined) {
            brightness = effect.parameters.brightness;
          }
        } else if (effect.type === 'brightness' && effect.parameters.brightness !== undefined) {
          isOn = effect.parameters.brightness > 0;
          isDarkRest = !isOn;
          brightness = effect.parameters.brightness;
        } else if (effect.type === 'on_off') {
          isOn = effect.parameters.state ?? true;
          isDarkRest = !isSwitch && !isOn;
        }
      });
      
      if (!isOn) {
        brightness = 0;
        color = { r: 0, g: 0, b: 0 };
      }
    
      // Apply pulse effect
      if (pulseEffect && pulseEffect.parameters.pulseSpeed && pulseEffect.parameters.pulseIntensity) {
        const pulseSpeed = pulseEffect.parameters.pulseSpeed;
        const pulseIntensity = pulseEffect.parameters.pulseIntensity;
        const pulseType = pulseEffect.parameters.pulseType || 'brightness';
        
        // Calculate pulse cycle (0 to 1)
        const pulseCycle = (currentTime.value * pulseSpeed) % 2;
        const pulseValue = Math.abs(Math.sin(pulseCycle * Math.PI));
        
        if (pulseType === 'brightness') {
          // Pulse brightness
          const pulseVariation = (pulseIntensity / 100) * pulseValue;
          brightness = Math.max(0, Math.min(100, brightness * (1 - pulseVariation * 0.5 + pulseVariation * pulseValue)));
        } else if (pulseType === 'color') {
          // Pulse color intensity (saturation)
          const pulseVariation = (pulseIntensity / 100) * pulseValue;
          const intensity = 1 - pulseVariation * 0.3 + pulseVariation * pulseValue;
          color = {
            r: Math.round(color.r * intensity),
            g: Math.round(color.g * intensity),
            b: Math.round(color.b * intensity)
          };
        }
      }
    
      // Apply beat-blink effect (flash on beats)
      if (beatBlinkEffect && beatBlinkEffect.parameters.beatBlinkEnabled) {
        // Check if we're near a beat (within 0.1s)
        const timeline = audioStore.timeline;
        const nearBeat = timeline.some(p => 
          Math.abs(p.time - currentTime.value) < 0.1 && p.beat
        );
        
        if (nearBeat) {
          // Flash white briefly
          color = { r: 255, g: 255, b: 255 };
          brightness = 100;
        }
      }

      nativeEffect = isOn ? effects.find(hasNativePreview) : undefined;
      if (nativeEffect) {
        const frame = getNativeFrame(nativeEffect, currentTime.value, 0);
        const peak = Math.max(frame.r, frame.g, frame.b);
        brightness = (peak / 255) * 100;
        color = peak > 0 ? scaleColor(frame, 255 / peak) : frame;
      }
    }
    
    // Switches never show colour, dimming, pulse or fades: on/off only (matches the YAML export).
    if (isSwitch) {
      // A plug keeps its last commanded state until the next cue; the export also turns plugs off at show end.
      const showEnded = audioStore.duration > 0 && currentTime.value >= audioStore.duration;
      const switchOn = !showEnded && (switchSpatialAffected
        ? switchSpatialOn
        : switchStateFromCues(light.id, currentTime.value));
      color = SWITCH_ON_COLOR;
      brightness = switchOn ? 100 : 0;
      isOn = switchOn;
      nativeEffect = undefined;
    }

    // Calculate actual color with brightness
    const factor = brightness / 100;
    const finalR = Math.round(color.r * factor);
    const finalG = Math.round(color.g * factor);
    const finalB = Math.round(color.b * factor);
    
    const isStrip = isStripType(light.type) && light.hasSegments && light.segmentCount;
    
    // Get segment pattern from effects - check all active effects for the pattern
    const effectWithPattern = effects.find(e => 
      e.parameters.segmentPattern && e.parameters.segmentPattern !== SegmentPattern.None
    );
    const segmentPattern = effectWithPattern?.parameters.segmentPattern;
    const segmentSpeed = effectWithPattern?.parameters.segmentSpeed || 5;
    const segmentColors = effectWithPattern?.parameters.segmentColors;
    const secondaryColor = segmentColors && segmentColors.length > 1 ? segmentColors[1] : undefined;

    // A switch holds its last state between cues, so "on" counts as active for the 3D house.
    const hasActiveEffect = isSwitch ? isOn : effects.length > 0 || (activeGlobalEffects.length > 0 && isOn);
    return {
      color, brightness, isOn, isDarkRest, hasActiveEffect, nativeEffect, finalR, finalG, finalB,
      isStrip: !!isStrip, segmentPattern, segmentSpeed, secondaryColor
    };
};

const drawPreview = () => {
  if (viewMode.value === '3d') return;
  if (!previewCanvas.value || !ctx.value) {
    console.log('Preview canvas not ready for drawing');
    return;
  }
  
  const rect = previewCanvas.value.getBoundingClientRect();
  
  // Clear canvas
  ctx.value.clearRect(0, 0, rect.width, rect.height);
  
  // Draw background grid
  ctx.value.strokeStyle = 'rgba(255, 255, 255, 0.1)';
  ctx.value.lineWidth = 1;
  for (let x = 0; x < rect.width; x += 50) {
    ctx.value.beginPath();
    ctx.value.moveTo(x, 0);
    ctx.value.lineTo(x, rect.height);
    ctx.value.stroke();
  }
  for (let y = 0; y < rect.height; y += 50) {
    ctx.value.beginPath();
    ctx.value.moveTo(0, y);
    ctx.value.lineTo(rect.width, y);
    ctx.value.stroke();
  }
  
  // Add canvas info overlay
  ctx.value.fillStyle = 'rgba(255, 255, 255, 0.5)';
  ctx.value.font = '14px sans-serif';
  ctx.value.fillText(`Canvas: ${rect.width}x${rect.height} | Lights: ${lightsStore.lights.length} | Effects: ${timelineStore.showEffects.length}`, 10, 20);
  
  // Check for active global effects first
  const activeGlobalEffects = timelineStore.globalEffectsAtTime(currentTime.value);
  
  // Get active effects at current time (will be empty if global effect is active)
  const activeEffects = timelineStore.effectsAtTime(currentTime.value);
  
  console.log('Drawing preview at time:', currentTime.value.toFixed(2), 'Lights:', lightsStore.lights.length, 'Active effects:', activeEffects.length, 'Global effects:', activeGlobalEffects.length);
  
  // Show message if no lights
  if (lightsStore.lights.length === 0) {
    ctx.value.fillStyle = 'rgba(255, 255, 255, 0.7)';
    ctx.value.font = '16px sans-serif';
    ctx.value.textAlign = 'center';
    ctx.value.fillText('No lights configured. Go back to Step 2 to add lights.', rect.width / 2, rect.height / 2);
    return;
  }
  
  // Show message if no effects
  if (timelineStore.showEffects.length === 0 && timelineStore.globalEffects.length === 0) {
    ctx.value.fillStyle = 'rgba(255, 255, 255, 0.7)';
    ctx.value.font = '16px sans-serif';
    ctx.value.textAlign = 'center';
    ctx.value.fillText('No effects generated. Go back to Step 3 and click "Auto-Generate".', rect.width / 2, rect.height / 2);
    // Still draw lights as gray circles
  }
  
  // Draw lights with current effects. Labels are collected and laid out afterwards so close lights never overprint each other.
  const labelBlocks: LabelBlock[] = [];
  lightsStore.lights.forEach(light => {
    console.log('Drawing light:', light.name, 'at position:', light.position);
    if (!isInShow(light)) {
      drawNotInShowLight(ctx.value!, light); // dimmed: the show never touches it
      labelBlocks.push(notInShowLabelBlock(light));
      return;
    }
    
    const frame = computeLightFrame(light, activeEffects, activeGlobalEffects);
    const { brightness, isDarkRest, nativeEffect, finalR, finalG, finalB, isStrip, segmentPattern, segmentSpeed, secondaryColor } = frame;
    
    if (isStrip && light.segmentCount) {
      // Draw LED strip with segments
      const stripWidth = 120;
      const stripHeight = 20;
      const visualSegmentCount = Math.min(light.segmentCount, 30); // Limit visual segments for performance
      const actualSegmentCount = light.segmentCount; // Use actual count for pattern calculations
      const segmentWidth = stripWidth / visualSegmentCount;
      const segmentDirection = light.segmentDirection || 'left-to-right';
      
      // Draw strip background
      ctx.value!.fillStyle = 'rgba(0, 0, 0, 0.3)';
      ctx.value!.fillRect(
        light.position.x - stripWidth / 2,
        light.position.y - stripHeight / 2,
        stripWidth,
        stripHeight
      );
      
      // Draw each segment with pattern
      for (let i = 0; i < visualSegmentCount; i++) {
        const segmentX = light.position.x - stripWidth / 2 + (i * segmentWidth);
        
        // Map visual segment index to logical segment index based on direction
        // Visual segments always render left-to-right, but logical index may be reversed
        let logicalSegmentIndex: number;
        if (segmentDirection === 'right-to-left') {
          // Visual segment 0 (leftmost) = Logical segment (actualSegmentCount - 1)
          // Scale the visual index to the actual segment count
          const visualRatio = i / visualSegmentCount;
          const logicalIndex = Math.floor((1 - visualRatio) * actualSegmentCount);
          logicalSegmentIndex = Math.max(0, Math.min(actualSegmentCount - 1, logicalIndex));
        } else {
          // Normal left-to-right: visual segment 0 = logical segment 0
          const visualRatio = i / visualSegmentCount;
          logicalSegmentIndex = Math.floor(visualRatio * actualSegmentCount);
          logicalSegmentIndex = Math.max(0, Math.min(actualSegmentCount - 1, logicalSegmentIndex));
        }
        
        // Get segment color based on pattern (using logical index)
        const segColor = getSegmentColor(
          logicalSegmentIndex,
          actualSegmentCount,
          segmentPattern,
          { r: finalR, g: finalG, b: finalB },
          secondaryColor,
          currentTime.value,
          segmentSpeed
        );
        
        // Apply brightness to segment color
        const segFinal = nativeEffect
          ? getNativeFrame(nativeEffect, currentTime.value, logicalSegmentIndex / actualSegmentCount)
          : scaleColor(segColor, brightness / 100);
        
        ctx.value!.fillStyle = `rgb(${segFinal.r}, ${segFinal.g}, ${segFinal.b})`;
        ctx.value!.fillRect(
          segmentX,
          light.position.y - stripHeight / 2,
          segmentWidth - 1,
          stripHeight
        );
        
        // Draw segment divider
        if (i < visualSegmentCount - 1) {
          ctx.value!.strokeStyle = 'rgba(0, 0, 0, 0.3)';
          ctx.value!.lineWidth = 1;
          ctx.value!.beginPath();
          ctx.value!.moveTo(segmentX + segmentWidth, light.position.y - stripHeight / 2);
          ctx.value!.lineTo(segmentX + segmentWidth, light.position.y + stripHeight / 2);
          ctx.value!.stroke();
        }
      }
      
      // Draw strip border
      ctx.value!.strokeStyle = brightness > 30 ? '#ffffff' : 'rgba(255, 255, 255, 0.3)';
      ctx.value!.lineWidth = 2;
      ctx.value!.strokeRect(
        light.position.x - stripWidth / 2,
        light.position.y - stripHeight / 2,
        stripWidth,
        stripHeight
      );
      
      // Draw direction arrow indicator
      const arrowY = light.position.y - stripHeight / 2 - 8;
      ctx.value!.fillStyle = '#ffffff';
      ctx.value!.font = '14px sans-serif';
      ctx.value!.textAlign = 'center';
      if (segmentDirection === 'right-to-left') {
        ctx.value!.fillText('←', light.position.x, arrowY);
      } else {
        ctx.value!.fillText('→', light.position.x, arrowY);
      }
      
      // Label with segment count and pattern (drawn after layout)
      const nativeLabel = nativeEffect
        ? isStripSceneCue(nativeEffect)
          ? `SCENE ${nativeEffect.parameters.nativeEffectName}`
          : nativeEffect.parameters.goveeMusicMode ?? nativeEffect.parameters.nativeEffectName ?? nativeEffect.parameters.lifxEffect
        : undefined;
      const patternLabel = isDarkRest
        ? ' • rest'
        : nativeLabel
          ? ` • ${nativeLabel}`
          : segmentPattern && segmentPattern !== SegmentPattern.None
            ? ` • ${segmentPattern}`
            : '';
      labelBlocks.push({
        id: light.id,
        x: light.position.x,
        y: light.position.y + stripHeight / 2 + 20,
        lines: [{ text: `${light.name} (${light.segmentCount} segments${patternLabel})`, font: '11px sans-serif', color: '#ffffff' }]
      });
    } else {
      // Draw light circle (for bulbs and non-segmented strips)
      ctx.value!.beginPath();
      ctx.value!.arc(light.position.x, light.position.y, 30, 0, Math.PI * 2);
      
      // Create gradient for glow effect
      const gradient = ctx.value!.createRadialGradient(
        light.position.x, light.position.y, 0,
        light.position.x, light.position.y, 30
      );
      gradient.addColorStop(0, `rgba(${finalR}, ${finalG}, ${finalB}, ${brightness / 100})`);
      gradient.addColorStop(0.6, `rgba(${finalR}, ${finalG}, ${finalB}, ${brightness / 200})`);
      gradient.addColorStop(1, 'rgba(0, 0, 0, 0)');
      
      ctx.value!.fillStyle = gradient;
      ctx.value!.fill();
      
      // Draw light border
      ctx.value!.beginPath();
      ctx.value!.arc(light.position.x, light.position.y, 15, 0, Math.PI * 2);
      ctx.value!.fillStyle = `rgb(${finalR}, ${finalG}, ${finalB})`;
      ctx.value!.fill();
      ctx.value!.strokeStyle = brightness > 30 ? '#ffffff' : 'rgba(255, 255, 255, 0.3)';
      ctx.value!.lineWidth = 2;
      ctx.value!.stroke();
      
      // Label (drawn after layout)
      labelBlocks.push({
        id: light.id,
        x: light.position.x,
        y: light.position.y + 45,
        lines: [{
          text: isDarkRest ? `${light.name} • rest` : nativeEffect ? `${light.name} ✨` : light.name,
          font: '11px sans-serif',
          color: isDarkRest ? 'rgba(255, 255, 255, 0.55)' : '#ffffff'
        }]
      });
    }
  });
  drawLabelBlocks(ctx.value!, layoutLabelBlocks(labelBlocks, (text, font) => { ctx.value!.font = font; return ctx.value!.measureText(text).width; }));
};

/** Per-light display state for the 3D house at the current time (mirrors the 2D canvas logic). */
const buildStates3d = (): Light3dStates => {
  const states: Light3dStates = {};
  const placements = new Map(resolveLightPlacements(lightsStore.lights).map(p => [p.lightId, p]));
  const activeEffects = timelineStore.effectsAtTime(currentTime.value);
  const activeGlobalEffects = timelineStore.globalEffectsAtTime(currentTime.value);

  for (const light of lightsStore.lights) {
    if (!isInShow(light)) {
      states[light.id] = { color: { r: 0, g: 0, b: 0 }, brightness: 0, isOn: false }; // not in the show: never lit
      continue;
    }
    const frame = computeLightFrame(light, activeEffects, activeGlobalEffects);
    const lit = frame.hasActiveEffect && frame.isOn && frame.brightness > 0;
    const state: Light3dStates[string] = {
      color: lit ? frame.color : { r: 0, g: 0, b: 0 },
      brightness: lit ? frame.brightness : 0,
      isOn: lit
    };

    if (lit && placements.get(light.id)?.fixtureMeshType === 'strip') {
      const visualCount = getSegmentCount3d(light);
      const actualCount = light.hasSegments && light.segmentCount ? light.segmentCount : visualCount;
      const reversed = light.segmentDirection === 'right-to-left';
      const colors: RGB[] = [];
      for (let i = 0; i < visualCount; i++) {
        const ratio = i / visualCount;
        const logical = Math.max(0, Math.min(actualCount - 1, Math.floor((reversed ? 1 - ratio : ratio) * actualCount)));
        colors.push(
          frame.nativeEffect
            ? getNativeFrame(frame.nativeEffect, currentTime.value, logical / actualCount)
            : scaleColor(
                getSegmentColor(
                  logical,
                  actualCount,
                  frame.segmentPattern,
                  { r: frame.finalR, g: frame.finalG, b: frame.finalB },
                  frame.secondaryColor,
                  currentTime.value,
                  frame.segmentSpeed
                ),
                frame.brightness / 100
              )
        );
      }
      state.segmentColors = colors;
    }
    states[light.id] = state;
  }
  return states;
};

const refreshPreview = () => {
  if (viewMode.value === '3d') {
    states3d.value = buildStates3d();
  } else {
    drawPreview();
  }
};

watch(viewMode, mode => {
  if (mode === '2d') {
    ctx.value = null;
    nextTick(initCanvas);
  } else {
    refreshPreview();
  }
});

watch(
  () => [timelineStore.effects, timelineStore.globalEffects, lightsStore.lights],
  () => {
    if (viewMode.value === '3d') refreshPreview();
  },
  { deep: true }
);

// Loaded shows may have no audio file: the preview then runs on a wall clock instead.
let silentClock: { startedAt: number; from: number } | null = null;

const animate = () => {
  if (!isPlaying.value) return;
  
  if (silentClock) {
    const t = silentClock.from + (performance.now() - silentClock.startedAt) / 1000;
    currentTime.value = Math.min(audioStore.duration, t);
    if (t >= audioStore.duration) {
      onAudioEnded();
      return;
    }
  } else if (audioElement.value) {
    // Sync with audio playback
    currentTime.value = audioElement.value.currentTime;
  }

  // A section preview stops at the section end and does not run into the next section.
  if (sectionPreviewEnd !== null && currentTime.value >= sectionPreviewEnd) {
    finishSectionPreview(sectionPreviewEnd);
    return;
  }
  
  refreshPreview();
  
  if (isPlaying.value) {
    animationFrameId.value = requestAnimationFrame(animate);
  }
};

/** End of the section being previewed, or null when the player is in normal (whole-song) mode. */
let sectionPreviewEnd: number | null = null;

/** Id of the preview request being played (from the store), or null when none is current. */
let activePreviewId: number | null = null;
/** Bumped on every play, pause and stop, so a play() that settles late can tell it was superseded. */
let playToken = 0;
/** Backstop that stops the preview at its end when animation frames are paused (background tab). */
let previewEndTimer: ReturnType<typeof setTimeout> | null = null;

const clearPreviewEndTimer = () => {
  if (previewEndTimer !== null) {
    clearTimeout(previewEndTimer);
    previewEndTimer = null;
  }
};

/** Forget the section preview. Playback state is left alone. */
const clearSectionPreview = () => {
  sectionPreviewEnd = null;
  activePreviewId = null;
  clearPreviewEndTimer();
  if (timelineStore.sectionPreview) timelineStore.stopSectionPreview();
};

/** Pause everything now and invalidate any play() that has not settled yet. */
const stopPlayback = () => {
  playToken++;
  isPlaying.value = false;
  silentClock = null;
  if (animationFrameId.value !== null) {
    cancelAnimationFrame(animationFrameId.value);
    animationFrameId.value = null;
  }
  audioElement.value?.pause();
};

/** The section ended: pause at its end time and leave the playhead there. */
const finishSectionPreview = (endTime: number) => {
  clearSectionPreview();
  stopPlayback();
  if (audioElement.value && audioStore.audioUrl) audioElement.value.currentTime = endTime;
  currentTime.value = endTime;
  refreshPreview();
};

/** Audio-based end check that works without animation frames. Re-arms itself until the end is reached. */
const enforcePreviewEnd = (id: number) => {
  previewEndTimer = null;
  const el = audioElement.value;
  if (activePreviewId !== id || sectionPreviewEnd === null || !el || !isPlaying.value) return;
  const remaining = sectionPreviewEnd - el.currentTime;
  if (remaining <= 0) {
    finishSectionPreview(sectionPreviewEnd);
  } else {
    previewEndTimer = setTimeout(() => enforcePreviewEnd(id), Math.max(20, remaining * 1000));
  }
};

/** Play button and slider are manual control, so they cancel a running section preview. */
const togglePreview = () => {
  clearSectionPreview();
  toggleSong();
};

const startSectionPreview = (request: { startTime: number; endTime: number; requestId: number }) => {
  // Pause first. This also makes a still-pending play() from an earlier request settle as superseded.
  stopPlayback();
  clearPreviewEndTimer();
  if (timelineStore.showEffects.length === 0 && timelineStore.globalEffects.length === 0) {
    clearSectionPreview(); // nothing to show yet
    return;
  }
  activePreviewId = request.requestId;
  sectionPreviewEnd = request.endTime;
  currentTime.value = request.startTime;
  onTimeChange();
  toggleSong();
  // toggleSong rewinds to 0 when the clock is already at the song end; section starts are always before that.
  if (!isPlaying.value) {
    clearSectionPreview(); // playback could not start
    return;
  }
  if (audioStore.audioUrl) {
    const id = request.requestId;
    previewEndTimer = setTimeout(() => enforcePreviewEnd(id), Math.max(20, (request.endTime - request.startTime) * 1000));
  }
};

const toggleSong = () => {
  if (!audioStore.audioUrl) {
    isPlaying.value = !isPlaying.value;
    if (isPlaying.value) {
      if (currentTime.value >= audioStore.duration) currentTime.value = 0;
      silentClock = { startedAt: performance.now(), from: currentTime.value };
      animationFrameId.value = requestAnimationFrame(animate);
    } else {
      silentClock = null;
      if (animationFrameId.value !== null) cancelAnimationFrame(animationFrameId.value);
    }
    return;
  }

  if (!audioElement.value) return;
  silentClock = null;

  isPlaying.value = !isPlaying.value;

  if (isPlaying.value) {
    // Start audio playback
    audioElement.value.currentTime = currentTime.value;
    const token = ++playToken;
    const previewId = activePreviewId;
    audioElement.value.play().catch(err => {
      // A newer play, pause or stop superseded this call (AbortError is expected): leave its state alone.
      if (token !== playToken) return;
      console.error('Audio playback failed:', err);
      isPlaying.value = false;
      if (animationFrameId.value !== null) {
        cancelAnimationFrame(animationFrameId.value);
        animationFrameId.value = null;
      }
      if (previewId !== null && previewId === activePreviewId) clearSectionPreview();
    });
    animationFrameId.value = requestAnimationFrame(animate);
  } else {
    // Pause audio playback
    playToken++;
    audioElement.value.pause();
    if (animationFrameId.value !== null) {
      cancelAnimationFrame(animationFrameId.value);
    }
  }
};

const onTimeChange = () => {
  if (silentClock) silentClock = { startedAt: performance.now(), from: currentTime.value };
  // Update audio position when slider is moved
  if (audioElement.value && audioStore.audioUrl) {
    audioElement.value.currentTime = currentTime.value;
  }
  // Always redraw preview when time changes (for scroll animation)
  refreshPreview();
};

const onAudioTimeUpdate = () => {
  const el = audioElement.value;
  if (!el) return;
  // Runs even when animation frames are paused (background tab): a section preview never plays past its end.
  if (sectionPreviewEnd !== null && isPlaying.value && el.currentTime >= sectionPreviewEnd) {
    finishSectionPreview(sectionPreviewEnd);
    return;
  }
  // Sync currentTime with audio
  if (!isPlaying.value) {
    currentTime.value = el.currentTime;
  }
};

const onSliderInput = () => {
  clearSectionPreview();
  onTimeChange();
};

watch(
  () => timelineStore.sectionPreview,
  request => {
    if (request) {
      startSectionPreview(request);
    } else if (sectionPreviewEnd !== null) {
      // Stop pressed, or the store cleared the preview (sections, show or effects changed).
      clearSectionPreview();
      stopPlayback();
    }
  }
);

// A new, cleared or reloaded analysis invalidates whatever is playing (Start Over, show load, re-analysis).
watch(
  () => audioStore.analysisResult,
  () => {
    clearSectionPreview();
    stopPlayback();
    currentTime.value = 0;
    refreshPreview();
  }
);

const onAudioEnded = () => {
  clearSectionPreview();
  isPlaying.value = false;
  silentClock = null;
  if (animationFrameId.value !== null) {
    cancelAnimationFrame(animationFrameId.value);
  }
  currentTime.value = 0;
  if (audioElement.value && audioStore.audioUrl) {
    audioElement.value.currentTime = 0;
  }
  refreshPreview();
};

let visibilityObserver: IntersectionObserver | null = null;

onMounted(() => {
  refreshPreview();

  // Use IntersectionObserver to detect when component becomes visible
  // This handles the case where v-show hides the component initially
  visibilityObserver = new IntersectionObserver((entries) => {
    entries.forEach(entry => {
      if (entry.isIntersecting && previewCanvas.value && !ctx.value) {
        // Component is now visible and canvas needs initialization
        console.log('EffectMapper canvas component became visible, initializing...');
        setTimeout(() => {
          initCanvas();
        }, 50);
      }
    });
  }, {
    threshold: 0.1 // Trigger when at least 10% visible
  });
  
  // Observe the preview section
  nextTick(() => {
    const previewSection = previewCanvas.value?.parentElement;
    if (previewSection && visibilityObserver) {
      visibilityObserver.observe(previewSection);
    }
    
    // Also try immediate initialization
    let attempts = 0;
    const tryInit = () => {
      attempts++;
      if (previewCanvas.value) {
        const rect = previewCanvas.value.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          initCanvas();
        } else if (attempts < 10) {
          // Retry up to 10 times (2 seconds total)
          setTimeout(tryInit, 200);
        }
      } else if (attempts < 10) {
        setTimeout(tryInit, 200);
      }
    };
    
    setTimeout(tryInit, 100);
  });
  
  window.addEventListener('resize', initCanvas);
});

onUnmounted(() => {
  if (visibilityObserver) {
    visibilityObserver.disconnect();
    visibilityObserver = null;
  }
  window.removeEventListener('resize', initCanvas);
  clearSectionPreview();
  stopPlayback();
});
</script>

<style scoped>
.effect-mapper-container {
  max-width: 1000px;
  margin: 0 auto;
  min-width: 0;
  box-sizing: border-box;
}

.effect-mapper-container .card,
.preview-section,
.preview-3d,
.preview-controls {
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
}

h2 {
  margin-bottom: 12px;
  font-size: 24px;
}

.description {
  color: #a0a0a0;
  margin-bottom: 24px;
  line-height: 1.6;
}

.view-toggle {
  display: flex;
  flex-wrap: wrap;
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
  gap: 8px;
  padding: 4px;
  margin-bottom: 16px;
  background: rgba(255, 255, 255, 0.04);
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 10px;
}

.view-toggle button {
  flex: 1 1 140px;
  min-width: 0;
  white-space: normal;
  background: transparent;
  color: #a0a0a0;
  padding: 10px 12px;
  font-size: 14px;
}

.view-toggle button:hover {
  transform: none;
  box-shadow: none;
  color: #e8e8e8;
}

.view-toggle button.active {
  background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
  color: #fff;
  box-shadow: 0 2px 10px rgba(102, 126, 234, 0.4);
}

.preview-3d {
  margin-bottom: 20px;
}

.scene-badges {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin: 10px 0 0;
  font-size: 13px;
  color: #a0a0a0;
}

.scene-badge {
  padding: 2px 8px;
  border: 1px dashed rgba(255, 255, 255, 0.6);
  border-radius: 999px;
  color: #e6e6e6;
  background: rgba(255, 255, 255, 0.08);
}

.scene-badge.pulse-badge {
  border-style: solid;
}

.scene-badge.pulse-badge.flashing {
  color: #fff;
  background: rgba(255, 215, 0, 0.28);
}

.preview-note {
  margin-top: 8px;
  font-size: 13px;
  color: #a0a0a0;
  text-align: center;
}

.preview-section {
  background: rgba(0, 0, 0, 0.3);
  border-radius: 12px;
  padding: 20px;
}

audio {
  display: none;
}

.preview-canvas {
  width: 100%;
  height: 500px;
  background: rgba(0, 0, 0, 0.5);
  border-radius: 8px;
  display: block;
  margin-bottom: 20px;
}

.preview-controls {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.control-button {
  padding: 16px 32px;
  font-size: 16px;
}

.time-control {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 16px;
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
}

.time-slider {
  min-width: 0;
  max-width: 100%;
}

@media (max-width: 480px) {
  .preview-section {
    padding: 12px;
  }

  .control-button {
    padding: 12px 16px;
  }

  .preview-canvas {
    height: 320px;
  }
}

.time-label {
  color: #a0a0a0;
  font-family: 'Courier New', monospace;
  font-size: 14px;
  min-width: 50px;
}

.time-slider {
  flex: 1;
  height: 8px;
  border-radius: 4px;
  outline: none;
  -webkit-appearance: none;
  background: rgba(255, 255, 255, 0.1);
}

.time-slider::-webkit-slider-thumb {
  -webkit-appearance: none;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: #667eea;
  cursor: pointer;
  box-shadow: 0 2px 8px rgba(102, 126, 234, 0.5);
}

.time-slider::-moz-range-thumb {
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: #667eea;
  cursor: pointer;
  border: none;
  box-shadow: 0 2px 8px rgba(102, 126, 234, 0.5);
}
</style>

