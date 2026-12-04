<template>
  <div v-if="planned" class="show-style-controls" data-testid="show-style-controls">
    <label class="style-field">
      Variation
      <select v-model.number="timelineStore.variation" aria-label="Variation" title="Rotates which palette colour and which light leads. The same number always gives the same show.">
        <option v-for="n in SHOW_VARIATIONS" :key="n" :value="n">{{ n }}</option>
      </select>
    </label>
    <label v-if="paletteTheme && !multicolor" class="style-toggle" title="Colorloop, Govee scenes and music modes bring their own colours and break the palette.">
      <input v-model="timelineStore.allowDeviceEffects" type="checkbox" />
      Allow device effects
    </label>
    <span class="palette-note" data-testid="palette-note" role="status">
      <template v-if="paletteTheme && locked">
        Palette locked:
        <span class="note-swatches">
          <span v-for="(color, index) in theme.colors" :key="index" class="note-swatch" :style="{ background: `rgb(${color.r}, ${color.g}, ${color.b})` }" :title="`rgb(${color.r}, ${color.g}, ${color.b})`"></span>
        </span>
        and white only, no device effects.
      </template>
      <template v-else-if="paletteTheme && multicolor">Multicolor palette: every colour is used, device effects are allowed.</template>
      <template v-else-if="paletteTheme">Device effects on: colorloop, scenes and music modes may add colours outside the palette.</template>
      <template v-else>Uses the devices' own scenes and music modes where they exist.</template>
    </span>

    <details v-if="showScenes" class="scene-allowlist" data-testid="scene-allowlist">
      <summary>Strip scenes that fit this palette ({{ checkedCount }} checked)</summary>
      <p class="scene-note" data-testid="scene-note">
        <template v-if="sceneNames.length === 0">
          No strip reports any scenes yet. Sync effects from Home Assistant in Step 2 (and pick a Scene entity for a strip in the light editor).
        </template>
        <template v-else>
          Nothing is checked until you pick: strips then do only the palette chase. A checked scene may run on a strip as one scene
          per section (never together with the chase, at most one change per strip per section, loud sections always chase).
          A scene brings its own colours and the designer cannot show them, so check only scenes you have seen look right with
          {{ theme.name }}. {{ cloudStrips }} of {{ strips.length }} strip{{ strips.length === 1 ? '' : 's' }} send scenes through the
          Govee cloud (Scene entity), at least 2 s apart. Takes effect the next time you generate.
        </template>
      </p>
      <div v-if="suggested.length > 0" class="scene-suggest" data-testid="scene-suggest">
        <span>Suggested for purple/gold: {{ suggested.join(', ') }}</span>
        <button type="button" class="secondary small" @click="checkSuggested">Check these {{ suggested.length }}</button>
      </div>
      <div v-if="sceneNames.length > 0" class="scene-tools">
        <input v-model="sceneFilter" type="search" class="scene-filter" placeholder="Filter scenes" aria-label="Filter scenes" />
        <button type="button" class="secondary small" :disabled="checkedCount === 0" @click="clearScenes">Uncheck all</button>
      </div>
      <div v-if="sceneNames.length > 0" class="scene-list" role="group" aria-label="Allowed strip scenes">
        <label v-for="name in visibleScenes" :key="name" class="scene-item" :title="sceneTitle(name)">
          <input type="checkbox" :checked="isChecked(name)" @change="toggleScene(name, ($event.target as HTMLInputElement).checked)" />
          {{ name }}
        </label>
        <span v-if="visibleScenes.length === 0" class="scene-empty">No scene matches "{{ sceneFilter }}".</span>
      </div>
    </details>

    <section class="pulse-lock visual-concept" data-testid="visual-concept">
      <label class="style-field" title="A visual concept gives the lights a role in the song instead of just flashing. Takes effect the next time you generate.">
        Visual concept
        <select :value="timelineStore.visualConcept" aria-label="Visual concept" data-testid="visual-concept-select" @change="setConcept(($event.target as HTMLSelectElement).value)">
          <option v-for="mode in VISUAL_CONCEPT_MODES" :key="mode" :value="mode" :disabled="mode === 'piano_keys' && !rig.ok" :title="mode === 'piano_keys' && !rig.ok ? rig.reason : undefined">{{ VISUAL_CONCEPT_LABELS[mode] }}</option>
        </select>
      </label>
      <span class="pulse-hint" data-testid="visual-concept-hint">{{ VISUAL_CONCEPT_HINT }} Takes effect the next time you generate.</span>
      <p v-if="!rig.ok" class="pulse-note" data-testid="visual-concept-rig" role="status">{{ rig.reason }}</p>
      <template v-if="timelineStore.visualConcept === 'piano_keys'">
        <p v-if="rig.ok" class="pulse-note" data-testid="visual-concept-strips">
          Strips, low notes to high notes: {{ rig.stage.join(' < ') }}. Slow lights (LIFX), cloud lamps and plugs are left to the rest of the show.
        </p>
        <p v-if="timelineStore.conceptReport?.needsReanalysis" class="pulse-note pulse-warning" data-testid="visual-concept-reanalyse" role="status">{{ VISUAL_CONCEPT_REANALYSE_WARNING }}</p>
        <div v-if="conceptSummary.length > 0" class="pulse-summary" data-testid="visual-concept-summary" role="status">
          <p v-for="(line, index) in conceptSummary" :key="index">{{ line }}</p>
        </div>
        <p v-else class="pulse-note" data-testid="visual-concept-summary-empty">Generate the show to see how many notes were played and what fell back or was dropped.</p>
      </template>
    </section>

    <section class="pulse-lock" data-testid="pulse-lock">
      <label class="style-toggle" title="Flash the lights on the repeating notes of the song (a bell ostinato, a drum groove), in each section's own colour. On by default for a new show (peaks and choruses); a show saved without this setting stays off.">
        <input type="checkbox" :checked="pulse.enabled" data-testid="pulse-enabled" @change="setPulse({ enabled: ($event.target as HTMLInputElement).checked })" />
        Pulse lock
      </label>
      <span class="pulse-hint">Flashes on the song's repeating notes, in the section colour. Takes effect the next time you generate.</span>

      <div v-if="pulse.enabled" class="pulse-body" data-testid="pulse-options">
        <div class="pulse-row">
          <label class="style-field">
            Where
            <select :value="pulse.scope" aria-label="Pulse scope" data-testid="pulse-scope" @change="setPulse({ scope: ($event.target as HTMLSelectElement).value as PulseScope })">
              <option value="all">All sections (calm ones at half rate)</option>
              <option value="no_calm">Everything but calm sections</option>
              <option value="peaks">Peaks and choruses only</option>
            </select>
          </label>
          <label class="style-field" :title="hasBands ? 'Follow the onsets of one frequency band.' : 'This analysis has no per-band onsets, so every choice follows all onsets. Analyze the song again to get them.'">
            Follow
            <select :value="pulse.band" aria-label="Pulse band" data-testid="pulse-band" :disabled="!hasBands" @change="setPulse({ band: ($event.target as HTMLSelectElement).value as PulseBand })">
              <option value="all">All notes</option>
              <option value="bass">Bass</option>
              <option value="mid">Mid</option>
              <option value="high">High</option>
            </select>
          </label>
          <label class="style-field" :title="hasBands ? BAND_ROUTING_HINT : 'This analysis has no per-band onsets, so routing has nothing to separate and is skipped. You can still switch it Off. Analyze the song again to get the band onsets.'">
            Band routing
            <select :value="pulse.bandRouting ?? 'off'" aria-label="Band routing" data-testid="pulse-band-routing" @change="setPulse({ bandRouting: ($event.target as HTMLSelectElement).value as BandRoutingMode })">
              <option v-for="mode in BAND_ROUTING_MODES" :key="mode" :value="mode" :disabled="!hasBands && mode !== 'off'">{{ BAND_ROUTING_LABELS[mode] }}</option>
            </select>
          </label>
          <label class="style-field" :title="SCENE_SECTIONS_HINT">
            Scene sections
            <select :value="pulse.sceneSections ?? 'keep'" aria-label="Scene sections" data-testid="pulse-scene-sections" @change="setPulse({ sceneSections: ($event.target as HTMLSelectElement).value as SceneSectionsMode })">
              <option v-for="mode in SCENE_SECTIONS_MODES" :key="mode" :value="mode">{{ SCENE_SECTIONS_LABELS[mode] }}</option>
            </select>
          </label>
        </div>
        <p v-if="pulse.sceneSections === 'pulse'" class="pulse-note" data-testid="pulse-scene-sections-note">
          Where Pulse Lock would be skipped only because the strips run a scene, the strip drops that scene for that section and flashes in the section colour on the local network (fewer cloud calls). Music modes and sections where another light already pulses are left alone.
        </p>
        <p class="pulse-note" data-testid="pulse-band-routing-note">
          <template v-if="(pulse.bandRouting ?? 'off') !== 'off' && !hasBands">This analysis has no per-band onsets, so band routing is skipped and every light follows the "Follow" choice. Switch routing to Off, or analyze the song again.</template>
          <template v-else-if="(pulse.bandRouting ?? 'off') === 'off'">Every light flashes on the same notes (the "Follow" choice).</template>
          <template v-else-if="pulse.bandRouting === 'auto'">Long strips and trees follow the bass, medium lights the mids, small accent lights the highs; a band set in a light's editor wins. A light whose band has no repeating pattern follows all notes, then the "Follow" choice.</template>
          <template v-else>Only lights with a band set in their editor follow it; every other light follows the "Follow" choice.</template>
        </p>
        <div class="pulse-row">
          <label class="style-toggle" :title="`Up to ${highCeilingCalls} Home Assistant calls per song instead of ${standardCeilingCalls} (1.5x the density-scaled local budget). Each call goes to the local network, but a long show makes the script large.`">
            <input type="checkbox" :checked="pulse.highCeiling" data-testid="pulse-ceiling" @change="setPulse({ highCeiling: ($event.target as HTMLInputElement).checked })" />
            Allow a higher call ceiling ({{ highCeilingCalls }} instead of {{ standardCeilingCalls }}) for full-song pulsing
          </label>
          <label class="style-toggle" title="Where no repeating pattern is found, flash on the beat grid. Off: no pulses without evidence.">
            <input type="checkbox" :checked="pulse.allowBeatGrid" data-testid="pulse-beatgrid" @change="setPulse({ allowBeatGrid: ($event.target as HTMLInputElement).checked })" />
            Pulse on the beat grid where no pattern is found
          </label>
        </div>

        <details class="pulse-group" data-testid="pulse-group">
          <summary>Lights that pulse ({{ pulseGroupCountText(participantCount, lightsStore.lights) }})</summary>
          <p class="pulse-note">
            Local lights that can pulse (LIFX over the LAN, Govee strips through the bridge). Plugs, switches and cloud-only
            lamps never pulse.
          </p>
          <div class="pulse-lights" role="group" aria-label="Lights that pulse">
            <label v-for="info in eligibleLights" :key="info.lightId" class="scene-item">
              <input type="checkbox" :checked="isInGroup(info.lightId)" :disabled="isInGroup(info.lightId) && participantCount <= 1" @change="toggleLight(info.lightId, ($event.target as HTMLInputElement).checked)" />
              {{ info.name }}
            </label>
          </div>
          <ul v-if="excludedLights.length > 0" class="pulse-excluded" data-testid="pulse-excluded">
            <li v-for="info in excludedLights" :key="info.lightId"><strong>{{ info.name }}</strong>: {{ info.reason }}</li>
          </ul>
        </details>

        <div v-if="summary.length > 0" class="pulse-summary" data-testid="pulse-summary" role="status">
          <p v-for="(line, index) in summary" :key="index">{{ line }}</p>
        </div>
        <p v-else class="pulse-note" data-testid="pulse-summary-empty">Generate the show to see what pulsed, what did not and why.</p>
        <p class="pulse-note">
          Flashes are placed on the detected note times. The lights respond after their own network and strip latency
          (about 50 ms is typical), so measure it on the real lights before trusting the sync.
        </p>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { LightType, type ColorTheme } from '../types/models';
import { useTimelineStore, SHOW_VARIATIONS } from '../stores/timelineStore';
import { useLightsStore } from '../stores/lightsStore';
import { hasSceneEntity, sceneNamesForStrips, stripSceneNames, suggestedSceneNames } from '../services/stripScenes';
import { isPaletteLockedShow, routeForTheme, SCENE_CHOREOGRAPHY_THEME } from '../services/planShow';
import { isMulticolorPalette } from '../services/sceneChoreographer';
import { pulseGroupCountText, showLights } from '../services/lightsInShow';
import { useAudioStore } from '../stores/audioStore';
import {
  pulseCallCeiling,
  describePulseLights,
  pulseParticipants,
  summarizePulseLock,
  type PulseLockSettings,
  type PulseScope
} from '../services/pulseLock';
import type { PulseBand } from '../services/pulseExtractor';
import { SCENE_SECTIONS_HINT, SCENE_SECTIONS_LABELS, SCENE_SECTIONS_MODES, type SceneSectionsMode } from '../services/pulseSceneSections';
import {
  VISUAL_CONCEPT_HINT,
  VISUAL_CONCEPT_LABELS,
  VISUAL_CONCEPT_MODES,
  VISUAL_CONCEPT_REANALYSE_WARNING,
  pianoKeysRigStatus,
  summarizeVisualConcept
} from '../services/visualConceptPass';
import { BAND_ROUTING_HINT, BAND_ROUTING_LABELS, BAND_ROUTING_MODES, onsetsHaveBandStrengths, type BandRoutingMode } from '../services/pulseBandRouting';

const props = defineProps<{ theme: ColorTheme }>();
const timelineStore = useTimelineStore();

/** Every palette theme and Scene Choreography is planned; Beat Blink, Dynamic, All Off and the hardware themes are not. */
const planned = computed(() => routeForTheme(props.theme) === 'planned');
/** A palette theme (not Scene Choreography, which keeps its premade device effects). */
const paletteTheme = computed(() => planned.value && props.theme.name !== SCENE_CHOREOGRAPHY_THEME);
const multicolor = computed(() => isMulticolorPalette(props.theme.colors));
const locked = computed(() => isPaletteLockedShow(props.theme, timelineStore.allowDeviceEffects));

// Strip scene allowlist (palette-locked shows only): the strips' scene names as checkboxes, saved per theme.
const lightsStore = useLightsStore();
// only strips that are in the show: a scene of a strip the show never touches is not a choice worth offering
const strips = computed(() => showLights(lightsStore.lights).filter(light => light.type === LightType.GoveeStrip));
const cloudStrips = computed(() => strips.value.filter(hasSceneEntity).length);
const sceneNames = computed(() => sceneNamesForStrips(strips.value));
const showScenes = computed(() => paletteTheme.value && locked.value && strips.value.length > 0);
const allowedLower = computed(() => new Set((timelineStore.sceneAllowlists[props.theme.name] ?? []).map(name => name.toLowerCase())));
const isChecked = (name: string) => allowedLower.value.has(name.toLowerCase());
const checkedCount = computed(() => sceneNames.value.filter(isChecked).length);
/** The purple/gold starter names that exist on these strips; only offered for the Advent palette, never checked by default. */
const suggested = computed(() => (props.theme.name === 'Advent' ? suggestedSceneNames(sceneNames.value) : []));
const sceneFilter = ref('');
const visibleScenes = computed(() => {
  const query = sceneFilter.value.trim().toLowerCase();
  return query ? sceneNames.value.filter(name => name.toLowerCase().includes(query)) : sceneNames.value;
});
const sceneTitle = (name: string) => {
  const key = name.toLowerCase();
  const on = strips.value.filter(strip => stripSceneNames(strip).some(n => n.toLowerCase() === key)).length;
  return `On ${on} of ${strips.value.length} strip${strips.value.length === 1 ? '' : 's'}`;
};
const toggleScene = (name: string, allowed: boolean) => timelineStore.setSceneAllowed(props.theme.name, name, allowed);
// Pulse lock (planned shows): settings are saved in the show file and used the next time the show is generated.
const audioStore = useAudioStore();
const pulse = computed(() => timelineStore.pulseLock);
const setPulse = (changes: Partial<PulseLockSettings>) => timelineStore.updatePulseLock(changes);
const standardCeilingCalls = computed(() => pulseCallCeiling(audioStore.duration || 120, timelineStore.density, false));
const highCeilingCalls = computed(() => pulseCallCeiling(audioStore.duration || 120, timelineStore.density, true));
// the same test `applyPulseLock` uses to decide whether band routing can run
const hasBands = computed(() => onsetsHaveBandStrengths(audioStore.analysisResult?.onsets));
const lightInfos = computed(() => describePulseLights(lightsStore.lights));
const eligibleLights = computed(() => lightInfos.value.filter(info => info.eligible));
const excludedLights = computed(() => lightInfos.value.filter(info => !info.eligible));
const participantIds = computed(() => new Set(pulseParticipants(lightsStore.lights, pulse.value).map(light => light.id)));
const participantCount = computed(() => participantIds.value.size);const isInGroup = (id: string) => participantIds.value.has(id);
const toggleLight = (id: string, on: boolean) => {
  const next = new Set(participantIds.value);
  if (on) next.add(id);
  else next.delete(id);
  if (next.size === 0) return; // at least one light stays in the group
  // every eligible light chosen is stored as "all eligible", so a light added later joins by default
  setPulse({ lightIds: next.size === eligibleLights.value.length ? [] : [...next] });
};
// Visual concept (planned shows): the choice is saved in the show file when not 'none' and used the next time the show is generated.
const rig = computed(() => pianoKeysRigStatus(lightsStore.lights));
const setConcept = (value: string) => timelineStore.chooseVisualConcept(value);
// the re-analyse warning has its own line above the summary, so it is not repeated inside it
const conceptSummary = computed(() => summarizeVisualConcept(timelineStore.conceptReport).filter(line => line !== VISUAL_CONCEPT_REANALYSE_WARNING));
const summary = computed(() => (timelineStore.pulseReport ? summarizePulseLock(timelineStore.pulseReport, { twoLane: timelineStore.activeExportMode === 'two-lane' }) : []));
const checkSuggested = () => {
  const current = timelineStore.sceneAllowlists[props.theme.name] ?? [];
  timelineStore.setSceneAllowlist(props.theme.name, [...current, ...suggested.value]);
};
const clearScenes = () => {
  const present = new Set(sceneNames.value.map(name => name.toLowerCase()));
  timelineStore.setSceneAllowlist(props.theme.name, (timelineStore.sceneAllowlists[props.theme.name] ?? []).filter(name => !present.has(name.toLowerCase())));
};
</script>

<style scoped>
.show-style-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  margin-bottom: 12px;
  color: #a0a0a0;
  font-size: 13px;
}

.style-field,
.style-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
}

.style-field select {
  width: auto;
  padding: 2px 6px;
  font-size: 13px;
}

.palette-note {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  opacity: 0.85;
}

.note-swatches {
  display: inline-flex;
  gap: 3px;
}

.scene-allowlist {
  flex: 1 1 100%;
  border: 1px solid rgba(255, 255, 255, 0.15);
  border-radius: 6px;
  padding: 6px 10px;
}

.scene-allowlist summary {
  cursor: pointer;
  color: #c8c8c8;
}

.scene-note {
  margin: 8px 0;
  font-size: 12px;
  line-height: 1.4;
}

.scene-suggest,
.scene-tools {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}

.scene-filter {
  width: 180px;
  padding: 3px 6px;
  font-size: 13px;
}

.scene-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(160px, 1fr));
  gap: 2px 12px;
  max-height: 220px;
  overflow-y: auto;
  padding: 4px 2px;
}

.scene-item {
  display: flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
  font-size: 13px;
}

.scene-empty {
  grid-column: 1 / -1;
  font-size: 12px;
}

.pulse-lock {
  flex: 1 1 100%;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  border: 1px solid rgba(255, 255, 255, 0.15);
  border-radius: 6px;
  padding: 6px 10px;
}

.pulse-hint,
.pulse-note {
  font-size: 12px;
  line-height: 1.4;
  opacity: 0.85;
}

.pulse-note {
  margin: 6px 0;
}

.pulse-warning {
  opacity: 1;
  color: #f2c14e;
}

.pulse-body {
  flex: 1 1 100%;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.pulse-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 16px;
  align-items: center;
}

.pulse-group summary {
  cursor: pointer;
  color: #c8c8c8;
}

.pulse-lights {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(160px, 1fr));
  gap: 2px 12px;
  max-height: 180px;
  overflow-y: auto;
  padding: 4px 2px;
}

.pulse-excluded {
  margin: 6px 0 0;
  padding-left: 18px;
  font-size: 12px;
  line-height: 1.4;
}

.pulse-summary {
  font-size: 12px;
  line-height: 1.45;
  color: #c8c8c8;
  border-left: 3px solid rgba(255, 215, 0, 0.55);
  padding-left: 8px;
}

.pulse-summary p {
  margin: 0 0 4px;
}

.note-swatch {
  width: 14px;
  height: 14px;
  border-radius: 3px;
  border: 1px solid rgba(255, 255, 255, 0.4);
}
</style>
