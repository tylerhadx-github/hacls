<template>
  <div class="audio-uploader">
    <div class="card">
      <h2>Step 1: Upload Your Music</h2>
      <p class="description">
        Upload your audio file (MP3, WAV, M4A, or FLAC) and we'll analyze it to detect beats,
        frequency bands, and tempo for your light show.
      </p>

      <div
        class="upload-zone"
        :class="{ 'drag-over': isDragOver }"
        @drop.prevent="handleDrop"
        @dragover.prevent="isDragOver = true"
        @dragleave.prevent="isDragOver = false"
        @click="triggerFileInput"
      >
        <input
          ref="fileInput"
          type="file"
          :accept="AUDIO_ACCEPT"
          @click.stop
          @change="handleFileSelect"
          style="display: none"
        />
        
        <div v-if="!audioStore.hasAudio" class="upload-prompt">
          <div class="upload-icon">🎵</div>
          <p>Drag & drop your audio file here</p>
          <p class="or">or</p>
          <button type="button" @click.stop="triggerFileInput">Browse Files</button>
          <p class="file-info">Max size: 10MB | Max duration: {{ SESSION_MODE ? 15 : 5 }} minutes</p>
          <p class="file-info">If Browse Files does nothing (some browsers and policies block the file dialog without any error), drag the file onto this box. Dragging always works.</p>
        </div>

        <div v-else class="file-selected">
          <div class="file-icon">✓</div>
          <p class="file-name">{{ audioStore.audioFile?.name }}</p>
          <button type="button" class="secondary" @click.stop="clearFile">Change File</button>
        </div>
      </div>

      <div v-if="pickerError && !audioStore.hasAnalysis" class="error" role="alert">
        {{ pickerError }}
      </div>

      <div v-if="audioStore.analysisError" class="error">
        {{ audioStore.analysisError }}
      </div>

      <div v-if="audioStore.isAnalyzing" class="analyzing">
        <div class="spinner"></div>
        <p>Analyzing audio... This may take 10-30 seconds.</p>
      </div>

      <div v-if="audioStore.hasAudio && !audioStore.isAnalyzing && !audioStore.hasAnalysis">
        <button @click="analyzeAudio" class="analyze-button">
          Analyze Audio
        </button>
      </div>

      <div v-if="audioStore.hasAnalysis" class="analysis-results">
        <h3 v-if="audioStore.analysisSource === 'analyzed'">Analysis Complete! ✨</h3>
        <h3 v-else>Show Loaded ✨ <span class="loaded-label">{{ audioStore.analysisLabel }}</span></h3>
        <p v-if="cacheMessage" class="cache-note">{{ cacheMessage }}</p>
        <p v-if="conceptNote" class="cache-note" data-testid="concept-reset-note">{{ conceptNote }}</p>
        <p v-if="audioStore.analysisSource === 'synthetic'" class="cache-note">
          This show has no saved audio analysis, so a placeholder beat grid is used. Effects and timing come from the script.
        </p>

        <div
          v-if="!audioStore.audioUrl"
          class="attach-audio"
          :class="{ 'drag-over': isAttachDragOver }"
          @dragover.prevent="isAttachDragOver = true"
          @dragleave.prevent="isAttachDragOver = false"
          @drop.prevent="handleAttachDrop"
        >
          <input
            ref="attachInput"
            type="file"
            :accept="AUDIO_ACCEPT"
            style="display: none"
            @change="handleAttachAudio"
          />
          <button type="button" class="secondary" @click="onAttachClick">
            🎵 Optional: Attach MP3/WAV for Audio Playback (skips analysis)
          </button>
          <p class="attach-hint">Or drag your song file onto this box. Dragging always works, even if the button does nothing.</p>
          <p v-if="pickerError" class="attach-error" role="alert">{{ pickerError }}</p>
        </div>
        <div v-else-if="audioStore.analysisSource !== 'analyzed'" class="cache-note">
          🎵 Playing {{ audioStore.audioFile?.name }} with the loaded show (not re-analyzed).
        </div>

        <WaveformViewer />
        
        <div class="stats">
          <div class="stat">
            <div class="stat-label">Duration</div>
            <div class="stat-value">{{ audioStore.duration.toFixed(1) }}s</div>
          </div>
          <div class="stat">
            <div class="stat-label">BPM</div>
            <div class="stat-value">{{ audioStore.bpm }}</div>
          </div>
          <div class="stat">
            <div class="stat-label">Timeline Points</div>
            <div class="stat-value">{{ audioStore.timeline.length }}</div>
          </div>
        </div>

        <button @click="emit('next')" class="next-button">
          Next: Configure Lights →
        </button>
      </div>
    </div>

    <ShowLoaderPanel @loaded="cacheMessage = ''; conceptNote = ''" />
  </div>
</template>

<script setup lang="ts">
import { SESSION_MODE } from '../services/haSessionApi';
import { ref } from 'vue';
import { useAudioStore } from '../stores/audioStore';
import { useTimelineStore } from '../stores/timelineStore';
import { audioService } from '../services/audioService';
import { showLibraryService, showLibraryState } from '../services/showLibraryService';
import WaveformViewer from './WaveformViewer.vue';
import ShowLoaderPanel from './ShowLoaderPanel.vue';

// Explicit extensions: a bare audio/* makes the Windows file dialog slow to open or appear not to open.
// Keep in sync with custom_components/hacls/audio_analyze.ALLOWED_EXTENSIONS (and the .NET analyzer).
const AUDIO_ACCEPT = '.mp3,.wav,.m4a,.flac,audio/mpeg,audio/wav,audio/mp4,audio/flac';
const AUDIO_MAX_BYTES = 10 * 1024 * 1024;
const isAudioFile = (file: File): boolean => /\.(mp3|wav|m4a|flac)$/i.test(file.name);

const emit = defineEmits<{ (e: 'next'): void }>();

const audioStore = useAudioStore();
const timelineStore = useTimelineStore();
const fileInput = ref<HTMLInputElement | null>(null);
const attachInput = ref<HTMLInputElement | null>(null);
const isDragOver = ref(false);
const cacheMessage = ref('');
/** Said once when a new song resets a visual concept that came from a saved show (the user had not touched the control). */
const conceptNote = ref('');

const PICKER_ERROR = 'The file picker could not open in this browser. Drag your song file onto the box instead; dragging always works.';
const pickerError = ref('');

/** Open the native file dialog. showPicker() is the explicit API; click() is the fallback. Adds no listeners. */
const openPicker = (input: HTMLInputElement | null) => {
  pickerError.value = '';
  if (!input) {
    pickerError.value = PICKER_ERROR;
    return;
  }
  try {
    input.showPicker();
    return;
  } catch {
    // showPicker() is missing or refused (older browser, no user activation): fall back to click()
  }
  try {
    input.click();
  } catch {
    pickerError.value = PICKER_ERROR;
  }
};

const triggerFileInput = () => openPicker(fileInput.value);

const onAttachClick = () => openPicker(attachInput.value);

const selectNewSong = (file: File) => {
  pickerError.value = '';
  if (file.size > AUDIO_MAX_BYTES) {
    pickerError.value = `That file is larger than ${AUDIO_MAX_BYTES / (1024 * 1024)}MB. Pick a shorter or smaller song.`;
    return;
  }
  showLibraryState.currentShowId = null;
  timelineStore.clearChaseData(); // markers belong to one song
  cacheMessage.value = '';
  conceptNote.value = '';
  audioStore.setAudioFile(file);
};

const handleFileSelect = (event: Event) => {
  pickerError.value = '';
  const target = event.target as HTMLInputElement;
  const file = target.files?.[0];
  if (file) {
    selectNewSong(file);
  }
};

const handleDrop = (event: DragEvent) => {
  isDragOver.value = false;
  const file = event.dataTransfer?.files[0];
  if (file && isAudioFile(file)) {
    selectNewSong(file);
  }
};

const isAttachDragOver = ref(false);

const handleAttachDrop = (event: DragEvent) => {
  isAttachDragOver.value = false;
  const file = event.dataTransfer?.files[0];
  if (file && isAudioFile(file)) {
    pickerError.value = '';
    audioStore.attachAudioFileOnly(file);
  }
};

const handleAttachAudio = (event: Event) => {
  pickerError.value = '';
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (file && isAudioFile(file)) audioStore.attachAudioFileOnly(file);
};

const clearFile = () => {
  pickerError.value = '';
  showLibraryState.currentShowId = null;
  timelineStore.clearChaseData();
  timelineStore.setShowSections(null);
  timelineStore.clearHistory();
  cacheMessage.value = '';
  conceptNote.value = '';
  audioStore.clearAudio();
  if (fileInput.value) {
    fileInput.value.value = '';
  }
};

const analyzeAudio = async () => {
  const file = audioStore.audioFile;
  if (!file) return;

  try {
    audioStore.setAnalyzing(true);
    const result = await audioService.analyzeAudio(file);
    audioStore.setAnalysisResult(result);
    pickerError.value = '';
    timelineStore.resetPulseLockForNewSong(); // a new song must not inherit the "off" of an old saved show that was opened first
    timelineStore.resetDirectorForNewSong(); // the Director's pick belonged to the old song
    // the same rule for the visual concept: one left over from a saved show (untouched since loading) goes back to off, and the user is told
    if (timelineStore.resetVisualConceptForNewSong()) conceptNote.value = 'Visual concept set back to Off for this new song (it came from the saved show you opened). Choose it again in Step 3 if you want it.';
    timelineStore.setShowSections(null);
    timelineStore.clearHistory();
  } catch (error: unknown) {
    const axiosData =
      error && typeof error === 'object' && 'response' in error
        ? (error as { response?: { data?: { error?: string } } }).response?.data?.error
        : undefined;
    const message =
      axiosData ||
      (error instanceof Error && error.message ? error.message : undefined) ||
      'Failed to analyze audio file';
    audioStore.setAnalysisError(message);
    return;
  }

  try {
    const cached = await showLibraryService.cacheAnalysis(file.name, audioStore.analysisResult!);
    // the same song analysed again gets its saved note chase markers back
    timelineStore.setChaseData(cached.chaseMarkers, cached.timingMarks);
    timelineStore.setShowSections(cached.showSections);
    cacheMessage.value = '💾 Analysis cached in this browser. Next time, load this song from “Saved Shows & Cached Songs” without re-analyzing.';
  } catch (error) {
    console.warn('Could not cache the analysis:', error);
  }
};
</script>

<style scoped>
.audio-uploader {
  max-width: 800px;
  margin: 0 auto;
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

.upload-zone {
  border: 2px dashed rgba(255, 255, 255, 0.2);
  border-radius: 12px;
  padding: 60px 40px;
  text-align: center;
  cursor: pointer;
  transition: all 0.3s ease;
  background: rgba(255, 255, 255, 0.02);
}

.upload-zone:hover {
  border-color: #667eea;
  background: rgba(102, 126, 234, 0.05);
}

.upload-zone.drag-over {
  border-color: #667eea;
  background: rgba(102, 126, 234, 0.1);
  transform: scale(1.02);
}

.upload-icon,
.file-icon {
  font-size: 64px;
  margin-bottom: 20px;
}

.upload-prompt p {
  margin: 12px 0;
  color: #e8e8e8;
}

.or {
  color: #a0a0a0;
  font-size: 13px;
}

.file-info {
  color: #a0a0a0;
  font-size: 12px;
  margin-top: 16px !important;
}

.file-selected {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 16px;
}

.file-name {
  font-weight: 500;
  color: #667eea;
}

.analyzing {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 16px;
  padding: 40px;
}

.analyzing p {
  color: #a0a0a0;
}

.analyze-button {
  width: 100%;
  padding: 16px;
  font-size: 16px;
  margin-top: 20px;
}

.analysis-results {
  margin-top: 30px;
  padding-top: 30px;
  border-top: 1px solid rgba(255, 255, 255, 0.1);
}

.analysis-results h3 {
  text-align: center;
  margin-bottom: 24px;
  color: #2ecc71;
}

.stats {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 20px;
  margin: 30px 0;
}

.stat {
  background: rgba(255, 255, 255, 0.03);
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 8px;
  padding: 20px;
  text-align: center;
}

.stat-label {
  color: #a0a0a0;
  font-size: 12px;
  text-transform: uppercase;
  letter-spacing: 0.5px;
  margin-bottom: 8px;
}

.stat-value {
  font-size: 28px;
  font-weight: bold;
  color: #667eea;
}

.next-button {
  width: 100%;
  padding: 16px;
  font-size: 16px;
}

.loaded-label {
  display: block;
  margin-top: 4px;
  color: #e8e8e8;
  font-size: 16px;
  font-weight: 500;
  overflow-wrap: anywhere;
}

.cache-note {
  color: #a0a0a0;
  font-size: 13px;
  text-align: center;
  margin: -12px 0 16px;
  line-height: 1.5;
}

.attach-audio {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  margin-bottom: 8px;
  padding: 14px;
  border: 2px dashed rgba(255, 255, 255, 0.2);
  border-radius: 10px;
}

.attach-audio.drag-over {
  border-color: #667eea;
  background: rgba(102, 126, 234, 0.1);
}

.attach-hint {
  margin: 0;
  color: #a0a0a0;
  font-size: 12px;
}

.attach-error {
  margin: 8px 0 0;
  color: #ffb4ac;
  font-size: 13px;
}

.attach-audio button {
  white-space: normal;
}

@media (max-width: 480px) {
  .upload-zone {
    padding: 32px 16px;
  }

  .stats {
    grid-template-columns: 1fr;
    gap: 10px;
  }
}
</style>

