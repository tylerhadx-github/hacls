<template>
  <!-- GitHub Pages static demo (DEMO_PAGES=1): song-synced house, no HA. -->
  <DemoShowKiosk v-if="isDemoPages" />
  <!-- Chromeless kiosk for a LAN-only Lovelace iframe (?view=preview3d). Prefer the Live House tab in HACLS. -->
  <House3dKiosk v-else-if="isPreview3dKiosk" />
  <div v-else class="hacls-shell">
    <SetupChecklist @goto-tab="setPanelTab" />
    <nav class="panel-tabs" role="tablist" aria-label="HACLS">
      <button
        v-for="tab in panelTabs"
        :key="tab.id"
        type="button"
        role="tab"
        :aria-selected="panelTab === tab.id"
        :class="{ active: panelTab === tab.id }"
        @click="setPanelTab(tab.id)"
      >
        {{ tab.label }}
      </button>
    </nav>

    <div class="panel-body">
      <House3dKiosk v-if="panelTab === 'live'" embedded />
      <LibraryPanel v-else-if="panelTab === 'library'" @opened="setPanelTab('designer')" />
      <SchedulePanel v-else-if="panelTab === 'schedule'" />
      <SettingsPanel v-else-if="panelTab === 'settings'" />
      <div v-else class="app-container">
        <header class="app-header">
          <h1>🎄 Christmas Light Show Generator</h1>
          <p>Create synchronized light shows for your Home Assistant setup</p>
          <div class="header-actions">
            <button
              class="secondary"
              :disabled="!audioStore.hasAnalysis || saving"
              :title="audioStore.hasAnalysis ? (SESSION_MODE ? 'Save to the HA library (IndexedDB as cache)' : 'Save lights, timeline and analysis to this browser') : 'Analyze or load a song first'"
              @click="saveShow"
            >
              {{ saving ? 'Saving…' : '💾 Save Show' }}
            </button>
            <button class="secondary" title="Configure lights on the 3D house" @click="openHouse3d">🏠 3D House</button>
            <button
              v-if="lightsStore.restorableLightCount > 0"
              class="secondary"
              title="Bring back the lights Start Over removed (lasts until you reload the page)"
              @click="restoreLights"
            >
              ↩ Restore lights ({{ lightsStore.restorableLightCount }})
            </button>
          </div>
          <p v-if="saveStatus" class="save-status" :class="saveStatus.kind" role="status">{{ saveStatus.message }}</p>
        </header>

        <nav class="steps" aria-label="Steps">
          <button
            v-for="step in steps"
            :key="step.number"
            type="button"
            class="step"
            :class="{ active: currentStep >= step.number, completed: currentStep > step.number, current: currentStep === step.number }"
            :disabled="!canReachStep(step.number)"
            :aria-current="currentStep === step.number ? 'step' : undefined"
            @click="goToStep(step.number)"
          >
            <span class="step-number">{{ step.number }}</span>
            <span class="step-label">{{ step.label }}</span>
          </button>
        </nav>

        <div class="content">
          <!-- Step 1: Upload Audio -->
          <div v-show="currentStep === 1" class="step-content">
            <AudioUploader @next="currentStep = 2" />
          </div>

          <!-- Step 2: Configure Lights -->
          <div v-show="currentStep === 2" class="step-content">
            <LightCanvas ref="lightCanvas" :active="currentStep === 2" />
            <div class="step-navigation">
              <button class="secondary" @click="currentStep = 1">Back</button>
              <button @click="goToTimeline" :disabled="!canProceedToTimeline">
                Next: Create Timeline
              </button>
            </div>
          </div>

          <!-- Step 3: Timeline Editor -->
          <div v-show="currentStep === 3" class="step-content">
            <TimelineEditor @preview-section="showSectionPreview" />
            <div class="step-navigation">
              <button class="secondary" @click="currentStep = 2">Back</button>
              <button @click="currentStep = 4" :disabled="!hasEffects">
                Next: Preview & Export
              </button>
            </div>
          </div>

          <!-- Step 4: Preview & Export -->
          <div v-show="currentStep === 4" class="step-content">
            <EffectMapper :active="currentStep === 4" />
            <!-- <ScriptManager /> -->
            <YamlExporter />
            <div class="step-navigation">
              <button class="secondary" @click="currentStep = 3">Back</button>
              <button @click="resetAll" class="danger">Start Over</button>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted } from 'vue';
import House3dKiosk from './components/House3dKiosk.vue';
import DemoShowKiosk from './components/DemoShowKiosk.vue';
import AudioUploader from './components/AudioUploader.vue';
import LightCanvas from './components/LightCanvas.vue';
import TimelineEditor from './components/TimelineEditor.vue';
import EffectMapper from './components/EffectMapper.vue';
// import ScriptManager from './components/ScriptManager.vue';
import YamlExporter from './components/YamlExporter.vue';
import LibraryPanel from './components/LibraryPanel.vue';
import SchedulePanel from './components/SchedulePanel.vue';
import SettingsPanel from './components/SettingsPanel.vue';
import SetupChecklist from './components/SetupChecklist.vue';
import { useAudioStore } from './stores/audioStore';
import { useLightsStore } from './stores/lightsStore';
import { useTimelineStore } from './stores/timelineStore';
import { showLibraryService, showLibraryState } from './services/showLibraryService';
import { cancelAllReadJobs, cancelReadJobsOutsideStep } from './services/scriptReadPolicy';
import {
  SESSION_MODE,
  putSessionLibraryAudio,
  putSessionLibraryShow,
} from './services/haSessionApi';
import { homeAssistantService } from './services/homeAssistantService';
import { refreshHousePacks } from './services/housePackService';

// GitHub Pages demo build: song-synced kiosk only (see DEMO_PAGES=1 in vite.config.ts).
const isDemoPages = typeof __DEMO_PAGES__ === 'boolean' && __DEMO_PAGES__;
// ?view=preview3d renders a chromeless 3D house for a Home Assistant Lovelace iframe card.
const isPreview3dKiosk = !isDemoPages && new URLSearchParams(window.location.search).get('view') === 'preview3d';

type PanelTab = 'designer' | 'live' | 'library' | 'schedule' | 'settings';
const PANEL_TABS: ReadonlyArray<{ id: PanelTab; label: string }> = [
  { id: 'designer', label: 'Designer' },
  { id: 'live', label: 'Live House' },
  { id: 'library', label: 'Library' },
  { id: 'schedule', label: 'Schedule' },
  { id: 'settings', label: 'Settings' },
];
const PANEL_TAB_IDS = new Set<string>(PANEL_TABS.map((t) => t.id));
const PANEL_TAB_KEY = 'hacls_panel_tab';

const isPanelTab = (value: string | null): value is PanelTab => !!value && PANEL_TAB_IDS.has(value);

const readPanelTab = (): PanelTab => {
  const fromUrl = new URLSearchParams(window.location.search).get('tab');
  if (isPanelTab(fromUrl)) return fromUrl;
  try {
    const stored = localStorage.getItem(PANEL_TAB_KEY);
    if (isPanelTab(stored)) return stored;
  } catch {
    // preference simply is not remembered
  }
  return 'designer';
};

const panelTabs = PANEL_TABS;
const panelTab = ref<PanelTab>(readPanelTab());

const setPanelTab = (tab: string) => {
  if (!isPanelTab(tab)) return;
  panelTab.value = tab;
  try {
    localStorage.setItem(PANEL_TAB_KEY, tab);
  } catch {
    // preference simply is not remembered
  }
  try {
    const url = new URL(window.location.href);
    url.searchParams.set('tab', tab);
    window.history.replaceState({}, '', url.toString());
  } catch {
    // URL sync is best-effort
  }
};

onMounted(() => {
  if (SESSION_MODE) homeAssistantService.initializeSession();
  void refreshHousePacks();
});

const steps = [
  { number: 1, label: 'Upload Audio' },
  { number: 2, label: 'Configure Lights' },
  { number: 3, label: 'Edit Timeline' },
  { number: 4, label: 'Preview & Export' }
];

const currentStep = ref(1);

// Steps stay mounted (v-show), so a Home Assistant read started on a step would keep running unseen after the user moves on.
// Leaving the step that owns a read job cancels it: no new reads are sent and its result is discarded.
watch(currentStep, step => cancelReadJobsOutsideStep(step));
const audioStore = useAudioStore();
const lightsStore = useLightsStore();
const timelineStore = useTimelineStore();
const lightCanvas = ref<{ showHouse3d: () => void } | null>(null);
const saving = ref(false);
const saveStatus = ref<{ kind: 'success' | 'error'; message: string } | null>(null);
let saveStatusTimer: ReturnType<typeof setTimeout> | undefined;

const canProceedToTimeline = computed(() => {
  return audioStore.hasAnalysis && lightsStore.lights.length > 0;
});

const hasEffects = computed(() => {
  return timelineStore.effects.length > 0;
});

const canReachStep = (step: number): boolean => {
  if (step <= 2) return true;
  if (step === 3) return canProceedToTimeline.value;
  return canProceedToTimeline.value && hasEffects.value;
};

// Section previews play in the Preview step, where the 3D house follows the playhead.
const showSectionPreview = () => {
  if (canReachStep(4)) currentStep.value = 4;
};

const goToTimeline = () => {
  if (canProceedToTimeline.value) {
    // Auto-generate effects if not already generated: the store defaults are Scene Choreography, sparse
    // density and premade device effects. Change Theme, density and Regenerate stay available in the editor.
    if (!timelineStore.autoGenerated) {
      timelineStore.autoGenerateEffects({ density: timelineStore.density, premade: timelineStore.premade });
    }
    currentStep.value = 3;
  }
};

const goToStep = (step: number) => {
  if (!canReachStep(step) || step === currentStep.value) return;
  if (step === 3) {
    goToTimeline();
    return;
  }
  currentStep.value = step;
};

const openHouse3d = () => {
  currentStep.value = 2;
  lightCanvas.value?.showHouse3d();
};

const showSaveStatus = (kind: 'success' | 'error', message: string) => {
  saveStatus.value = { kind, message };
  clearTimeout(saveStatusTimer);
  saveStatusTimer = setTimeout(() => (saveStatus.value = null), 5000);
};

const saveShow = async () => {
  saving.value = true;
  try {
    const show = showLibraryService.buildCurrentShow();
    if (SESSION_MODE) {
      try {
        await putSessionLibraryShow(show.id, show as unknown as Record<string, unknown>);
        const file = audioStore.audioFile;
        if (file && show.audioFileName) {
          await putSessionLibraryAudio(show.audioFileName, file).catch(() => undefined);
        }
        await showLibraryService.saveShow(show).catch(() => undefined);
        showLibraryState.currentShowId = show.id;
        showSaveStatus(
          'success',
          `Saved “${show.name}” (${show.effects.length} effects, ${show.lights.length} lights) to the HA library.`
        );
        return;
      } catch (haError) {
        // Fall back to IndexedDB when the library API is not merged yet.
        const saved = await showLibraryService.saveShow(show);
        showLibraryState.currentShowId = saved.id;
        const detail = haError instanceof Error ? haError.message : 'HA library unavailable';
        showSaveStatus(
          'success',
          `Saved “${saved.name}” to this browser (${detail}). Use Library → Upload when the API is ready.`
        );
        return;
      }
    }
    const saved = await showLibraryService.saveShow(show);
    showLibraryState.currentShowId = saved.id;
    showSaveStatus(
      'success',
      `Saved “${saved.name}” (${saved.effects.length} effects, ${saved.lights.length} lights) to this browser.`
    );
  } catch (error) {
    showSaveStatus('error', error instanceof Error ? error.message : 'Could not save the show.');
  } finally {
    saving.value = false;
  }
};

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;

/** Names exactly what Start Over erases, and what can still be brought back. */
const startOverMessage = (): string => {
  const lightCount = lightsStore.lights.length;
  const effectCount = timelineStore.effects.length;
  const globalCount = timelineStore.globalEffects.length;
  const sectionCount = timelineStore.showSections?.length ?? 0;
  return [
    'Start over? This will erase:',
    `• ${plural(lightCount, 'saved light')}`,
    `• ${plural(effectCount, 'timeline effect')}${globalCount > 0 ? ` and ${plural(globalCount, 'global effect')}` : ''}`,
    `• ${sectionCount > 0 ? plural(sectionCount, 'edited song section') : 'edited song sections (none edited)'}`,
    '• the loaded song and its analysis',
    '',
    lightCount === 0 && lightsStore.restorableLightCount > 0
      ? `There are no saved lights now, so nothing is lost here. The ${plural(lightsStore.restorableLightCount, 'light')} from your earlier Start Over can still be restored with “Restore lights” until you reload the page; this Start Over keeps that. The timeline, sections and song cannot be restored.`
      : lightCount > 0
      ? 'Afterwards, “Restore lights” brings the saved lights back until you reload the page. The timeline, sections and song cannot be restored; Save Show first if you need them.'
      : 'There are no saved lights to restore. The timeline, sections and song cannot be restored.'
  ].join('\n');
};

const restoreLights = () => {
  const count = lightsStore.restoreLights();
  if (count > 0) showSaveStatus('success', `Restored ${plural(count, 'light')}.`);
};

const resetAll = () => {
  if (confirm(startOverMessage())) {
    cancelAllReadJobs('start-over');
    showLibraryState.currentShowId = null;
    showLibraryState.mqttTopic = null;
    timelineStore.stopSectionPreview();
    audioStore.clearAudio();
    lightsStore.clearAll({ keepBackup: true });
    timelineStore.clearEffects();
    timelineStore.clearChaseData();
    timelineStore.setShowSections(null);
    timelineStore.clearHistory();
    currentStep.value = 1;
  }
};
</script>

<style scoped>
.hacls-shell {
  display: flex;
  flex-direction: column;
  min-height: 100vh;
  height: 100%;
}

.panel-tabs {
  flex: 0 0 auto;
  display: flex;
  gap: 4px;
  padding: 0 12px;
  background: #0a0e1a;
  border-bottom: 1px solid rgba(255, 255, 255, 0.1);
  z-index: 20;
}

.panel-tabs button {
  background: transparent;
  border: none;
  border-bottom: 2px solid transparent;
  border-radius: 0;
  color: #a0a0a0;
  padding: 12px 16px;
  font-size: 14px;
  font-weight: 500;
  box-shadow: none;
  cursor: pointer;
}

.panel-tabs button:hover {
  color: #e8e8e8;
  background: rgba(255, 255, 255, 0.04);
  transform: none;
  box-shadow: none;
}

.panel-tabs button.active {
  color: #e8e8e8;
  border-bottom-color: #667eea;
}

.panel-body {
  flex: 1 1 auto;
  position: relative;
  min-height: 0;
}

.app-container {
  max-width: 1400px;
  margin: 0 auto;
  padding: 20px 16px 40px;
}

.app-header {
  text-align: center;
  margin-bottom: 40px;
}

.app-header h1 {
  font-size: 36px;
  margin-bottom: 8px;
  background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
  -webkit-background-clip: text;
  -webkit-text-fill-color: transparent;
  background-clip: text;
}

.app-header p {
  color: #a0a0a0;
  font-size: 16px;
}

.header-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 10px;
  margin-top: 16px;
}

.save-status {
  margin-top: 10px;
  font-size: 13px;
}

.app-header .save-status.success {
  color: #8ff0b6;
}

.app-header .save-status.error {
  color: #ffb4ac;
}

.steps {
  display: flex;
  justify-content: space-between;
  margin-bottom: 40px;
  position: relative;
}

button.step {
  background: none;
  border: none;
  padding: 0;
  border-radius: 8px;
  color: inherit;
  font: inherit;
  cursor: pointer;
}

button.step:hover:not(:disabled) {
  transform: none;
  box-shadow: none;
}

button.step:hover:not(:disabled) .step-number {
  border-color: #667eea;
  box-shadow: 0 0 14px rgba(102, 126, 234, 0.45);
}

button.step:disabled {
  opacity: 1;
  cursor: not-allowed;
}

button.step:disabled .step-label {
  opacity: 0.55;
}

button.step:focus-visible {
  outline: 2px solid #667eea;
  outline-offset: 4px;
}

.step.current .step-label {
  text-decoration: underline;
  text-underline-offset: 4px;
}

.steps::before {
  content: '';
  position: absolute;
  top: 20px;
  left: 10%;
  right: 10%;
  height: 2px;
  background: rgba(255, 255, 255, 0.1);
  z-index: 0;
}

.step {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  position: relative;
  z-index: 1;
}

.step-number {
  width: 40px;
  height: 40px;
  border-radius: 50%;
  background: rgba(255, 255, 255, 0.05);
  border: 2px solid rgba(255, 255, 255, 0.1);
  display: flex;
  align-items: center;
  justify-content: center;
  font-weight: bold;
  margin-bottom: 8px;
  transition: all 0.3s ease;
}

.step.active .step-number {
  background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
  border-color: #667eea;
  box-shadow: 0 0 20px rgba(102, 126, 234, 0.5);
}

.step.completed .step-number {
  background: #2ecc71;
  border-color: #2ecc71;
}

.step-label {
  font-size: 13px;
  color: #a0a0a0;
  text-align: center;
}

.step.active .step-label {
  color: #e8e8e8;
  font-weight: 500;
}

.content {
  min-height: 500px;
}

.step-content {
  animation: fadeIn 0.3s ease;
}

@keyframes fadeIn {
  from {
    opacity: 0;
    transform: translateY(10px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.step-navigation {
  display: flex;
  justify-content: space-between;
  margin-top: 30px;
  padding-top: 20px;
  border-top: 1px solid rgba(255, 255, 255, 0.1);
}
</style>

