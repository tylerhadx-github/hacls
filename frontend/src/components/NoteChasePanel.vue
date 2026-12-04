<template>
  <div class="chase-panel">
    <div class="chase-header" @click="open = !open">
      <h4>🎹 Note Chase &amp; Timing Import</h4>
      <span class="chase-summary">
        {{ timelineStore.chaseMarkers.length }} marker{{ timelineStore.chaseMarkers.length === 1 ? '' : 's' }}
        · {{ timelineStore.timingMarks.length }} imported time{{ timelineStore.timingMarks.length === 1 ? '' : 's' }}
      </span>
      <button type="button" class="secondary small" @click.stop="open = !open">{{ open ? '✕ Close' : '✏️ Edit' }}</button>
    </div>

    <div v-if="open" class="chase-body">
      <p class="chase-note">
        Inside a marker, one local-LAN light lights up per note, stepping left to right (right to left for “down”).
        Notes come from the timing you import, else the analyzer's detected notes, else the beat flags.
        Markers apply when effects are generated with the <strong>Scene Choreography</strong> theme
        (use ↻ Regenerate after changing them).
      </p>
      <p v-if="themeName && themeName !== 'Scene Choreography'" class="chase-warn">
        The selected theme is “{{ themeName }}”. Note chase markers only apply to Scene Choreography.
      </p>
      <p v-if="chaseLightNames.length === 0" class="chase-warn">
        No local-LAN lights (LIFX bulbs, Govee strips) are configured, so a chase has nothing to step through.
      </p>
      <p v-else class="chase-note">Chase lights, left to right: {{ chaseLightNames.join(', ') }}.</p>

      <!-- Timing import -->
      <div class="chase-section">
        <div class="chase-section-title">1. Import timing (optional)</div>
        <div
          class="drop-box"
          :class="{ 'drag-over': isDragOver }"
          @dragover.prevent="isDragOver = true"
          @dragleave.prevent="isDragOver = false"
          @drop.prevent="handleDrop"
        >
          <strong>Drop a file here</strong>
          <span>.mid MIDI file, Audacity label export, or a list of seconds (.txt)</span>
          <button type="button" class="secondary small" @click="chooseFile">Or choose a file…</button>
          <input ref="fileInput" type="file" accept=".mid,.midi,.txt,.csv,text/plain" class="hidden-input" @change="handleFileSelect" />
        </div>
        <textarea
          v-model="pasteText"
          class="paste-box"
          rows="3"
          spellcheck="false"
          placeholder="…or paste text here. Audacity labels: start&lt;TAB&gt;end&lt;TAB&gt;label per line. Seconds: one per line or comma separated (6.14, 6.37, 6.56)."
        ></textarea>
        <div class="chase-row">
          <button type="button" class="secondary small" :disabled="!pasteText.trim()" @click="importPasted">Import pasted text</button>
          <button
            type="button"
            class="secondary small"
            :disabled="timelineStore.timingMarks.length === 0"
            @click="clearTiming"
          >Clear imported timing</button>
          <span v-if="timelineStore.timingMarks.length > 0" class="chase-muted">
            Using {{ timelineStore.timingMarks.length }} imported times
            ({{ formatSeconds(timelineStore.timingMarks[0].time) }} – {{ formatSeconds(timelineStore.timingMarks[timelineStore.timingMarks.length - 1].time) }})
          </span>
        </div>
        <div v-if="imported && imported.tracks.length > 1" class="chase-row track-row">
          <span class="chase-muted">MIDI tracks to use:</span>
          <label v-for="track in imported.tracks" :key="track.index" class="track-choice">
            <input type="checkbox" :value="track.index" v-model="selectedTracks" @change="applyTrackSelection" />
            {{ track.name }} ({{ track.noteCount }})
          </label>
        </div>
        <div v-if="status" class="chase-status" :class="status.kind">
          {{ status.message }}
          <div v-for="warning in status.warnings" :key="warning" class="chase-muted">{{ warning }}</div>
        </div>
      </div>

      <!-- Markers -->
      <div class="chase-section">
        <div class="chase-section-title">2. Note chase markers</div>
        <div v-if="timelineStore.chaseMarkers.length === 0" class="chase-muted">No markers yet. Add a time range below.</div>
        <div v-for="marker in timelineStore.chaseMarkers" :key="marker.id" class="marker-row">
          <label class="field">
            Start (s)
            <input
              type="number"
              min="0"
              step="0.1"
              class="num"
              :value="marker.startTime"
              @change="editMarker(marker.id, 'startTime', $event)"
            />
          </label>
          <label class="field">
            End (s)
            <input
              type="number"
              min="0"
              step="0.1"
              class="num"
              :value="marker.endTime"
              @change="editMarker(marker.id, 'endTime', $event)"
            />
          </label>
          <label class="field">
            Direction
            <select :value="marker.direction" @change="editDirection(marker.id, $event)">
              <option value="up">Up (left → right)</option>
              <option value="down">Down (right → left)</option>
            </select>
          </label>
          <span class="marker-info">{{ markerInfo(marker) }}</span>
          <button type="button" class="danger small" @click="timelineStore.deleteChaseMarker(marker.id)">Delete</button>
        </div>

        <div class="marker-row add-row">
          <label class="field">
            Start (s)
            <input v-model.number="newStart" type="number" min="0" step="0.1" class="num" />
          </label>
          <label class="field">
            End (s)
            <input v-model.number="newEnd" type="number" min="0" step="0.1" class="num" />
          </label>
          <label class="field">
            Direction
            <select v-model="newDirection">
              <option value="up">Up (left → right)</option>
              <option value="down">Down (right → left)</option>
            </select>
          </label>
          <button type="button" class="secondary small" @click="addMarker">+ Add marker</button>
        </div>
        <div v-if="markerError" class="chase-status error">{{ markerError }}</div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { useTimelineStore } from '../stores/timelineStore';
import { useAudioStore } from '../stores/audioStore';
import { useLightsStore } from '../stores/lightsStore';
import { showLights } from '../services/lightsInShow';
import { chaseLightOrder, pickChaseNotes, type ChaseDirection, type NoteChaseMarker } from '../services/noteChase';
import {
  TIMING_IMPORT_LIMITS,
  parseTimingFile,
  parseTimingText,
  type TimingImportResult,
  type TimingImportSuccess
} from '../services/timingImport';

defineProps<{ themeName?: string }>();

const timelineStore = useTimelineStore();
const audioStore = useAudioStore();
const lightsStore = useLightsStore();

const open = ref(timelineStore.chaseMarkers.length > 0 || timelineStore.timingMarks.length > 0);
const isDragOver = ref(false);
const pasteText = ref('');
const fileInput = ref<HTMLInputElement | null>(null);
const status = ref<{ kind: 'success' | 'error'; message: string; warnings: string[] } | null>(null);
const markerError = ref('');
const imported = ref<TimingImportSuccess | null>(null);
const selectedTracks = ref<number[]>([]);
const newStart = ref(0);
const newEnd = ref(2);
const newDirection = ref<ChaseDirection>('up');

const chaseLightNames = computed(() => chaseLightOrder(showLights(lightsStore.lights), 'up').map(light => light.name));

const formatSeconds = (value: number): string => `${value.toFixed(2)} s`;

const sources = computed(() => ({
  timingMarks: timelineStore.timingMarks,
  onsets: audioStore.analysisResult?.onsets,
  timeline: audioStore.timeline
}));

const SOURCE_LABEL = { imported: 'imported timing', onsets: 'analyzer notes', beats: 'beat flags', none: '' } as const;

/** Notes found inside a marker, and where they came from, plus what the last generation did with it. */
const markerInfo = (marker: NoteChaseMarker): string => {
  const { source, times } = pickChaseNotes(marker, sources.value);
  const found = times.length === 0 ? 'no notes found in this range (the normal look is kept)' : `${times.length} notes from ${SOURCE_LABEL[source]}`;
  const report = timelineStore.chaseReports.find(r => r.markerId === marker.id);
  return report && report.cues > 0 ? `${found} · last generation: ${report.cues} cues` : found;
};

const showImport = (result: TimingImportResult, name: string) => {
  if (!result.ok) {
    status.value = { kind: 'error', message: result.error, warnings: [] };
    return;
  }
  imported.value = result;
  selectedTracks.value = result.tracks.map(track => track.index);
  timelineStore.setTimingMarks(result.marks);
  status.value = {
    kind: 'success',
    message: `Imported ${result.summary}${name ? ` from “${name}”` : ''}. It replaces any earlier import.`,
    warnings: result.warnings
  };
};

/** Keep only the notes of the ticked MIDI tracks. */
const applyTrackSelection = () => {
  if (!imported.value) return;
  const chosen = new Set(selectedTracks.value);
  const marks = imported.value.marks.filter(mark => mark.track === undefined || chosen.has(mark.track));
  timelineStore.setTimingMarks(marks);
  status.value = {
    kind: marks.length > 0 ? 'success' : 'error',
    message: marks.length > 0 ? `Using ${marks.length} notes from ${chosen.size} track${chosen.size === 1 ? '' : 's'}.` : 'No tracks are ticked, so no timing is used.',
    warnings: []
  };
};

const readFile = async (file: File) => {
  if (file.size > TIMING_IMPORT_LIMITS.maxBytes) {
    status.value = { kind: 'error', message: `“${file.name}” is too large (${(file.size / 1048576).toFixed(1)} MB). The limit is ${TIMING_IMPORT_LIMITS.maxBytes / 1048576} MB.`, warnings: [] };
    return;
  }
  try {
    showImport(parseTimingFile(new Uint8Array(await file.arrayBuffer()), file.name), file.name);
  } catch {
    status.value = { kind: 'error', message: `Could not read “${file.name}”.`, warnings: [] };
  }
};

const handleDrop = async (event: DragEvent) => {
  isDragOver.value = false;
  const file = event.dataTransfer?.files?.[0];
  if (file) {
    await readFile(file);
    return;
  }
  // dragged text (for example selected from another window)
  const text = event.dataTransfer?.getData('text/plain') ?? '';
  if (text.trim()) showImport(parseTimingText(text), '');
  else status.value = { kind: 'error', message: 'Nothing readable was dropped. Drop a file, or paste text below.', warnings: [] };
};

/** The extra route: the normal file input. The browser picker may not open on every machine; drag and drop does not need it. */
const chooseFile = () => fileInput.value?.click();

const handleFileSelect = async (event: Event) => {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (file) await readFile(file);
};

const importPasted = () => {
  showImport(parseTimingText(pasteText.value), 'pasted text');
};

const clearTiming = () => {
  timelineStore.setTimingMarks([]);
  imported.value = null;
  selectedTracks.value = [];
  status.value = null;
};

const addMarker = () => {
  const problem = timelineStore.addChaseMarker(Number(newStart.value), Number(newEnd.value), newDirection.value);
  markerError.value = problem ?? '';
  if (!problem) {
    // suggest the next two seconds after this marker
    newStart.value = Number(newEnd.value);
    newEnd.value = Math.round((Number(newEnd.value) + 2) * 10) / 10;
  }
};

const editMarker = (id: string, field: 'startTime' | 'endTime', event: Event) => {
  const input = event.target as HTMLInputElement;
  const marker = timelineStore.chaseMarkers.find(m => m.id === id);
  const value = input.value.trim() === '' ? NaN : Number(input.value);
  const problem = timelineStore.updateChaseMarker(id, field === 'startTime' ? { startTime: value } : { endTime: value });
  markerError.value = problem ?? '';
  if (problem && marker) input.value = String(marker[field]); // put the last valid value back
};

const editDirection = (id: string, event: Event) => {
  const direction = (event.target as HTMLSelectElement).value === 'down' ? 'down' : 'up';
  markerError.value = timelineStore.updateChaseMarker(id, { direction }) ?? '';
};
</script>

<style scoped>
.chase-panel {
  background: rgba(255, 255, 255, 0.03);
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 8px;
  padding: 12px 16px;
  margin-bottom: 20px;
}

.chase-header {
  display: flex;
  align-items: center;
  gap: 12px;
  cursor: pointer;
}

.chase-header h4 {
  margin: 0;
  font-size: 16px;
  color: #e8e8e8;
}

.chase-summary {
  flex: 1;
  color: #a0a0a0;
  font-size: 12px;
}

.chase-body {
  margin-top: 12px;
}

.chase-note,
.chase-muted {
  color: #a0a0a0;
  font-size: 12px;
  line-height: 1.5;
}

.chase-note {
  margin: 0 0 8px;
}

.chase-warn {
  margin: 0 0 8px;
  padding: 6px 10px;
  border-left: 3px solid #f0ad4e;
  background: rgba(240, 173, 78, 0.1);
  border-radius: 4px;
  font-size: 12px;
  color: #f5cf8e;
}

.chase-section {
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px solid rgba(255, 255, 255, 0.08);
}

.chase-section-title {
  font-size: 13px;
  font-weight: 600;
  color: #e8e8e8;
  margin-bottom: 8px;
}

.drop-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  padding: 12px;
  border: 2px dashed rgba(102, 126, 234, 0.5);
  border-radius: 8px;
  background: rgba(102, 126, 234, 0.05);
  font-size: 13px;
  text-align: center;
  transition: all 0.2s ease;
}

.drop-box span {
  color: #a0a0a0;
  font-size: 12px;
}

.drop-box.drag-over {
  border-color: #667eea;
  background: rgba(102, 126, 234, 0.2);
}

.hidden-input {
  display: none;
}

.paste-box {
  width: 100%;
  margin-top: 8px;
  font-family: 'Courier New', monospace;
  font-size: 12px;
  resize: vertical;
}

.chase-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
}

.track-choice {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin: 0;
  font-size: 12px;
}

.chase-status {
  margin-top: 8px;
  padding: 6px 10px;
  border-radius: 4px;
  font-size: 12px;
}

.chase-status.success {
  background: rgba(46, 204, 113, 0.1);
  border: 1px solid rgba(46, 204, 113, 0.3);
  color: #8ff0b6;
}

.chase-status.error {
  background: rgba(231, 76, 60, 0.1);
  border: 1px solid rgba(231, 76, 60, 0.3);
  color: #ffb4ac;
}

.marker-row {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 10px;
  margin-bottom: 8px;
  padding: 8px;
  background: rgba(0, 0, 0, 0.2);
  border: 1px solid rgba(255, 255, 255, 0.08);
  border-radius: 6px;
}

.marker-row.add-row {
  background: transparent;
  border-style: dashed;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0;
  font-size: 11px;
}

.num {
  width: 84px;
  padding: 4px 8px;
  font-size: 13px;
  font-family: 'Courier New', monospace;
}

.field select {
  padding: 4px 8px;
  font-size: 13px;
}

.marker-info {
  flex: 1;
  min-width: 140px;
  color: #a0a0a0;
  font-size: 12px;
}

button.small {
  padding: 6px 12px;
  font-size: 12px;
}

@media (max-width: 600px) {
  .chase-header {
    flex-wrap: wrap;
  }
}
</style>
