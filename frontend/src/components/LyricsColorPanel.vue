<template>
  <div class="lyrics-panel">
    <div class="lyrics-header" @click="open = !open">
      <h4>🎤 Lyrics Color Words</h4>
      <span class="lyrics-summary">
        {{ timelineStore.lyricWords.length }} word{{ timelineStore.lyricWords.length === 1 ? '' : 's' }}
        <template v-if="matchedCount > 0"> · {{ matchedCount }} color hit{{ matchedCount === 1 ? '' : 's' }}</template>
      </span>
      <button type="button" class="secondary small" @click.stop="open = !open">{{ open ? '✕ Close' : '✏️ Edit' }}</button>
    </div>

    <div v-if="open" class="lyrics-body">
      <p class="lyrics-note">
        Import word-timed lyrics (enhanced LRC or HACLS JSON). When a word matches the short color list
        (red, green, blue, white, gold, …), Scene Choreography adds a flash on your local-LAN RGB lights.
        Use ↻ Regenerate after importing.
      </p>
      <p v-if="themeName && themeName !== 'Scene Choreography'" class="lyrics-warn">
        The selected theme is “{{ themeName }}”. Color-word cues apply when generating with Scene Choreography.
      </p>
      <p class="lyrics-note">
        Color words: {{ colorWordList }}.
      </p>

      <div
        class="drop-box"
        :class="{ 'drag-over': isDragOver }"
        @dragover.prevent="isDragOver = true"
        @dragleave.prevent="isDragOver = false"
        @drop.prevent="handleDrop"
      >
        <strong>Drop a file here</strong>
        <span>.json timing, .lrc (enhanced preferred), or .txt</span>
        <button type="button" class="secondary small" @click="chooseFile">Or choose a file…</button>
        <input
          ref="fileInput"
          type="file"
          accept=".json,.lrc,.txt,application/json,text/plain"
          class="hidden-input"
          @change="handleFileSelect"
        />
      </div>

      <textarea
        v-model="pasteText"
        class="paste-box"
        rows="4"
        spellcheck="false"
        placeholder='…or paste JSON: { "version": 1, "words": [{ "t": 12.3, "d": 0.4, "w": "red" }] }&#10;or enhanced LRC: [00:12.30]&lt;00:12.30&gt;red &lt;00:12.70&gt;green'
      ></textarea>

      <div class="lyrics-row">
        <button type="button" class="secondary small" :disabled="!pasteText.trim()" @click="importPasted">
          Import pasted text
        </button>
        <button
          type="button"
          class="secondary small"
          :disabled="timelineStore.lyricWords.length === 0"
          @click="clearLyrics"
        >
          Clear lyrics
        </button>
      </div>

      <div v-if="status" class="lyrics-status" :class="status.kind">
        {{ status.message }}
        <div v-for="warning in status.warnings" :key="warning" class="lyrics-muted">{{ warning }}</div>
      </div>

      <details v-if="timelineStore.lyricWords.length > 0" class="preview">
        <summary>Preview first words</summary>
        <ul>
          <li v-for="(word, i) in previewWords" :key="`${word.t}-${word.w}-${i}`">
            {{ formatSeconds(word.t) }} — {{ word.w }}
            <span v-if="isColorWord(word.w)" class="hit">color</span>
          </li>
        </ul>
      </details>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { useTimelineStore } from '../stores/timelineStore';
import { COLOR_WORD_MAP, matchColorWords } from '../services/colorWordCues';
import { parseLyricsFile, parseLyricsText } from '../services/lyricsImport';

defineProps<{ themeName?: string }>();

const timelineStore = useTimelineStore();
const open = ref(timelineStore.lyricWords.length > 0);
const pasteText = ref('');
const isDragOver = ref(false);
const fileInput = ref<HTMLInputElement | null>(null);
const status = ref<{ kind: 'success' | 'error'; message: string; warnings: string[] } | null>(null);

const colorWordList = Object.keys(COLOR_WORD_MAP).sort().join(', ');
const matchedCount = computed(() => matchColorWords(timelineStore.lyricWords).length);
const previewWords = computed(() => timelineStore.lyricWords.slice(0, 12));

const formatSeconds = (value: number): string => {
  const m = Math.floor(value / 60);
  const s = (value % 60).toFixed(2).padStart(5, '0');
  return `${m}:${s}`;
};

const isColorWord = (word: string): boolean => {
  const key = word.toLowerCase().replace(/[^a-z]/g, '');
  return key in COLOR_WORD_MAP;
};

const chooseFile = () => fileInput.value?.click();

const applyResult = (result: Awaited<ReturnType<typeof parseLyricsText>>) => {
  if (!result.ok) {
    status.value = { kind: 'error', message: result.error, warnings: [] };
    return;
  }
  timelineStore.setLyricWords(result.words);
  status.value = {
    kind: 'success',
    message: result.summary,
    warnings: result.warnings
  };
  open.value = true;
};

const importPasted = () => applyResult(parseLyricsText(pasteText.value));

const handleFileSelect = async (event: Event) => {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  applyResult(await parseLyricsFile(file));
};

const handleDrop = async (event: DragEvent) => {
  isDragOver.value = false;
  const file = event.dataTransfer?.files?.[0];
  if (!file) return;
  applyResult(await parseLyricsFile(file));
};

const clearLyrics = () => {
  timelineStore.setLyricWords([]);
  status.value = { kind: 'success', message: 'Cleared imported lyrics.', warnings: [] };
};
</script>

<style scoped>
.lyrics-panel {
  margin: 16px 0 20px;
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.03);
  overflow: hidden;
}

.lyrics-header {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 14px;
  cursor: pointer;
}

.lyrics-header h4 {
  margin: 0;
  flex: 1;
  font-size: 15px;
}

.lyrics-summary {
  color: #a0a0a0;
  font-size: 12px;
}

.lyrics-body {
  padding: 0 14px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.lyrics-note,
.lyrics-muted {
  margin: 0;
  color: #a0a0a0;
  font-size: 13px;
  line-height: 1.4;
}

.lyrics-warn {
  margin: 0;
  color: #ffb4ac;
  font-size: 13px;
}

.drop-box {
  border: 1px dashed rgba(255, 255, 255, 0.2);
  border-radius: 8px;
  padding: 16px;
  text-align: center;
  display: flex;
  flex-direction: column;
  gap: 6px;
  align-items: center;
  color: #c8d0e0;
  font-size: 13px;
}

.drop-box.drag-over {
  border-color: #667eea;
  background: rgba(102, 126, 234, 0.08);
}

.paste-box {
  width: 100%;
  box-sizing: border-box;
  background: rgba(0, 0, 0, 0.25);
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 6px;
  color: #e8e8e8;
  padding: 8px 10px;
  font-family: ui-monospace, monospace;
  font-size: 12px;
  resize: vertical;
}

.lyrics-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.hidden-input {
  display: none;
}

.small {
  padding: 4px 10px;
  font-size: 12px;
}

.lyrics-status {
  font-size: 13px;
  padding: 8px 10px;
  border-radius: 6px;
}

.lyrics-status.success {
  background: rgba(46, 204, 113, 0.12);
  color: #8ff0b6;
}

.lyrics-status.error {
  background: rgba(231, 76, 60, 0.12);
  color: #ffb4ac;
}

.preview {
  font-size: 12px;
  color: #c8d0e0;
}

.preview ul {
  margin: 8px 0 0;
  padding-left: 18px;
}

.hit {
  margin-left: 6px;
  color: #8ff0b6;
  font-size: 11px;
}
</style>
