<template>
  <details class="sync-panel" :class="{ stale: isStale }" data-testid="sync-panel" @toggle="onToggle">
    <summary data-testid="sync-panel-summary">
      <span class="sync-title">{{ SYNC_PANEL_TITLE }}</span>
      <span v-if="open && model && model.reactivity !== null" class="sync-badge" :class="`tone-${model.tone}`" data-testid="sync-badge">{{ model.reactivity }}/100</span>
      <span v-else-if="!open" class="sync-closed-hint">Open to score the show on screen</span>
    </summary>

    <div v-if="open" class="sync-body">
      <p v-if="isStale" class="sync-stale" data-testid="sync-stale" role="status">
        Settings changed. This score is for the show on screen, made with the previous settings; Regenerate to score the new ones.
      </p>

      <p v-if="busy && !model" class="sync-note" data-testid="sync-loading" role="status">Scoring the show...</p>
      <template v-if="model">
        <div class="sync-head" :class="{ updating: busy }">
          <span v-if="model.reactivity !== null" class="sync-number" :class="`tone-${model.tone}`" data-testid="sync-number" aria-label="Reactivity out of 100">{{ model.reactivity }}</span>
          <p class="sync-headline" :data-status="model.status" data-testid="sync-headline" role="status">{{ model.headline }}</p>
          <span v-if="busy" class="sync-updating" data-testid="sync-updating">Updating...</span>
        </div>
        <p v-if="model.status === 'error'" class="sync-error" data-testid="sync-error" role="alert">{{ model.error }}</p>

        <ul v-if="model.notes.length > 0" class="sync-notes" data-testid="sync-notes">
          <li v-for="(line, index) in model.notes" :key="index">{{ line }}</li>
        </ul>

        <dl v-if="model.rows.length > 0" class="sync-rows" data-testid="sync-rows" :class="{ updating: busy }">
          <div v-for="row in model.rows" :key="row.id" class="sync-row" :data-testid="`sync-row-${row.id}`">
            <dt>{{ row.label }}</dt>
            <dd class="sync-value" :class="`tone-${row.tone}`">{{ row.value }}</dd>
            <dd class="sync-detail">
              {{ row.detail }}
              <span v-for="(line, index) in row.lines ?? []" :key="index" class="sync-line">{{ line }}</span>
            </dd>
          </div>
        </dl>

        <p v-if="model.globalEffectsIgnored > 0" class="sync-note" data-testid="sync-global-note">
          {{ model.globalEffectsIgnored }} spatial effect{{ model.globalEffectsIgnored === 1 ? '' : 's' }} are not scored; the score reads the per-light cues only.
        </p>
        <p class="sync-caption" data-testid="sync-caption">{{ SYNC_PANEL_CAPTION }}</p>
      </template>
    </div>
  </details>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import { useTimelineStore } from '../stores/timelineStore';
import { useLightsStore } from '../stores/lightsStore';
import { useAudioStore } from '../stores/audioStore';
import {
  SYNC_PANEL_CAPTION,
  SYNC_PANEL_TITLE,
  buildSyncPanel,
  lightsSignature,
  syncPanelKey,
  type SyncPanelInput,
  type SyncPanelModel
} from '../services/showSyncPanel';

/**
 * The score is computed only while this panel is open, and only when what it reads changed:
 *  - closed: nothing is read or computed (no watcher touches the cues), so hand edits cost the timeline nothing;
 *  - open: edits and Regenerate re-run it after a short quiet period, and a result with the same key (the timeline hash
 *    plus lights, analysis and sections) is reused, so toggling the panel or the stale bar costs nothing.
 */
const DEBOUNCE_MS = 400;

const timelineStore = useTimelineStore();
const lightsStore = useLightsStore();
const audioStore = useAudioStore();

const open = ref(false);
const busy = ref(false);
const model = shallowRef<SyncPanelModel | null>(null);
let timer: ReturnType<typeof setTimeout> | undefined;

// marked stale together with the Step 3 stale bar: the same store getter decides both
const isStale = computed(() => timelineStore.isSettingsStale);

const gather = (): SyncPanelInput => ({
  cues: timelineStore.showEffects,
  lights: lightsStore.lights,
  analysis: audioStore.analysisResult,
  sections: audioStore.hasAnalysis ? timelineStore.getShowSections(audioStore.duration, audioStore.timeline) : [],
  globalEffectCount: timelineStore.globalEffects.length,
  visualConcept: timelineStore.lastGenerated?.settings.visualConcept ?? 'off'
});

const run = () => {
  timer = undefined;
  if (!open.value) return;
  const input = gather();
  // The key is the memo: the same timeline hash, lights, analysis and sections give the same score.
  let key: string | undefined;
  try {
    key = syncPanelKey(input);
  } catch {
    key = undefined; // buildSyncPanel hits the same error and turns it into the panel's error state
  }
  if (key !== undefined && model.value && model.value.key === key) {
    busy.value = false;
    return;
  }
  model.value = buildSyncPanel(input, key);
  busy.value = false;
};

const schedule = (immediate: boolean) => {
  if (timer !== undefined) clearTimeout(timer);
  if (immediate) {
    busy.value = !model.value;
    // one macrotask later, so the open panel paints its "Scoring..." line before the work
    timer = setTimeout(run, 0);
  } else {
    busy.value = true;
    timer = setTimeout(run, DEBOUNCE_MS);
  }
};

const onToggle = (event: Event) => {
  open.value = (event.target as HTMLDetailsElement).open;
  if (open.value) schedule(true);
  else {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    busy.value = false;
  }
};

// Everything below tracks nothing while the panel is closed (the getter returns before it reads a cue).
// depth 1: an edit replaces an element of the array, so the watcher fires without walking every cue's fields.
watch(
  () => (open.value ? timelineStore.effects : null),
  () => { if (open.value) schedule(false); },
  { deep: 1 }
);
watch(
  () => (open.value ? [timelineStore.globalEffects.length, lightsSignature(lightsStore.lights, true), audioStore.songKey, timelineStore.showSections, timelineStore.lastGenerated?.settings.visualConcept ?? 'off'] : null),
  () => { if (open.value) schedule(false); },
  { deep: 1 }
);

onBeforeUnmount(() => {
  if (timer !== undefined) clearTimeout(timer);
});
</script>

<style scoped>
.sync-panel {
  margin-bottom: 12px;
  border: 1px solid rgba(255, 255, 255, 0.15);
  border-radius: 6px;
  padding: 6px 10px;
  color: #a0a0a0;
  font-size: 13px;
}

.sync-panel.stale {
  border-color: rgba(245, 166, 35, 0.65);
  background: rgba(245, 166, 35, 0.06);
}

.sync-panel summary {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 10px;
  cursor: pointer;
  color: #c8c8c8;
}

.sync-title {
  font-weight: 600;
}

.sync-closed-hint {
  font-size: 12px;
  opacity: 0.75;
}

.sync-badge {
  padding: 1px 8px;
  border-radius: 10px;
  font-size: 12px;
  font-weight: 700;
  background: rgba(255, 255, 255, 0.08);
}

.sync-body {
  margin-top: 8px;
}

.sync-stale {
  margin: 0 0 8px;
  padding: 6px 10px;
  border-radius: 6px;
  background: rgba(245, 166, 35, 0.16);
  border: 1px solid rgba(245, 166, 35, 0.65);
  color: #ffd580;
  font-size: 12px;
}

.sync-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
}

.sync-head.updating,
.sync-rows.updating {
  opacity: 0.55;
}

.sync-number {
  min-width: 2.2em;
  font-size: 28px;
  font-weight: 800;
  line-height: 1;
  text-align: center;
}

.sync-headline {
  flex: 1 1 220px;
  margin: 0;
  color: #d8d8d8;
  line-height: 1.4;
}

.sync-updating {
  font-size: 12px;
  color: #ffd580;
}

.sync-error {
  margin: 6px 0 0;
  font-size: 12px;
  color: #ff9c9c;
  word-break: break-word;
}

.sync-notes {
  margin: 8px 0 0;
  padding-left: 18px;
  font-size: 12px;
  line-height: 1.45;
}

.sync-rows {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 8px;
  margin: 10px 0 0;
}

.sync-row {
  align-self: start;
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 2px 8px;
  padding: 6px 8px;
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.04);
}

.sync-row dt {
  margin: 0;
  color: #c8c8c8;
  font-weight: 600;
}

.sync-row dd {
  margin: 0;
}

.sync-value {
  font-weight: 700;
  text-align: right;
}

.sync-detail {
  grid-column: 1 / -1;
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 12px;
  line-height: 1.4;
}

.sync-line {
  opacity: 0.9;
}

.sync-note {
  margin: 8px 0 0;
  font-size: 12px;
}

.sync-caption {
  margin: 10px 0 0;
  font-size: 12px;
  font-style: italic;
  line-height: 1.45;
  opacity: 0.85;
}

.tone-good { color: #7fdc8f; }
.tone-ok { color: #ffd580; }
.tone-bad { color: #ff9c9c; }
.tone-neutral { color: #c8c8c8; }

@media (max-width: 480px) {
  .sync-rows {
    grid-template-columns: 1fr;
  }
}
</style>
