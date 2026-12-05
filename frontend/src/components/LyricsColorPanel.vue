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
        Fetch timed lyrics (LRCLIB lookup, or Whisper when installed) or import a file. When a word matches the
        short color list (red, green, blue, white, gold, …), Scene Choreography adds a flash on your local-LAN RGB
        lights. Use ↻ Regenerate after lyrics land.
      </p>
      <p v-if="themeName && themeName !== 'Scene Choreography'" class="lyrics-warn">
        The selected theme is “{{ themeName }}”. Color-word cues apply when generating with Scene Choreography.
      </p>
      <p class="lyrics-note">
        Color words: {{ colorWordList }}.
      </p>

      <div v-if="SESSION_MODE" class="fetch-box">
        <label>
          Song title
          <input v-model="fetchTitle" type="text" autocomplete="off" placeholder="Track title for lookup" />
        </label>
        <label>
          Artist <span class="lyrics-muted">(optional)</span>
          <input v-model="fetchArtist" type="text" autocomplete="off" placeholder="Artist" />
        </label>
        <div class="lyrics-row">
          <button
            type="button"
            class="secondary small"
            :disabled="fetching !== null || !fetchTitle.trim()"
            @click="fetchLookup"
          >
            {{ fetching === 'lookup' ? 'Looking up…' : 'Fetch lyrics (LRCLIB)' }}
          </button>
          <button
            type="button"
            class="secondary small"
            :disabled="fetching !== null || !audioStore.audioFile"
            :title="!audioStore.audioFile ? 'Load/analyze audio first' : 'Optional: needs faster-whisper on the HA host'"
            @click="fetchWhisper"
          >
            {{ fetching === 'whisper' ? whisperProgress : 'Transcribe with Whisper' }}
          </button>
        </div>
        <p class="lyrics-muted">
          Lookup uses the public LRCLIB API. Whisper uses in-process
          <code>faster-whisper</code> when available, otherwise a local sidecar at
          <code>127.0.0.1:8791</code> (optional; not required for HACS).
        </p>
      </div>
      <p v-else class="lyrics-note">
        Fetch/Transcribe need the HACLS panel session. Import below still works offline.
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
import { computed, ref, watch } from 'vue';
import { useTimelineStore } from '../stores/timelineStore';
import { useAudioStore } from '../stores/audioStore';
import { COLOR_WORD_MAP, matchColorWords } from '../services/colorWordCues';
import { parseLyricsFile, parseLyricsText, type LyricWord } from '../services/lyricsImport';
import {
  SESSION_MODE,
  fetchSessionLyricsJob,
  postSessionLyricsFetch,
  postSessionLyricsWhisper,
} from '../services/haSessionApi';

defineProps<{ themeName?: string }>();

const timelineStore = useTimelineStore();
const audioStore = useAudioStore();
const open = ref(timelineStore.lyricWords.length > 0);
const pasteText = ref('');
const isDragOver = ref(false);
const fileInput = ref<HTMLInputElement | null>(null);
const status = ref<{ kind: 'success' | 'error' | 'info'; message: string; warnings: string[] } | null>(null);
const fetchTitle = ref('');
const fetchArtist = ref('');
const fetching = ref<'lookup' | 'whisper' | null>(null);
const whisperProgress = ref('Transcribing…');

const colorWordList = Object.keys(COLOR_WORD_MAP).sort().join(', ');
const matchedCount = computed(() => matchColorWords(timelineStore.lyricWords).length);
const previewWords = computed(() => timelineStore.lyricWords.slice(0, 12));

watch(
  () => audioStore.audioFile?.name,
  (name) => {
    if (!name || fetchTitle.value.trim()) return;
    fetchTitle.value = name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
  },
  { immediate: true },
);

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

const setStatus = (
  kind: 'success' | 'error' | 'info',
  message: string,
  warnings: string[] = [],
) => {
  status.value = { kind, message, warnings };
};

const applyWords = (words: LyricWord[], summary: string, warnings: string[] = []) => {
  timelineStore.setLyricWords(words);
  setStatus('success', summary, warnings);
  open.value = true;
};

const applyResult = (result: Awaited<ReturnType<typeof parseLyricsText>>) => {
  if (!result.ok) {
    setStatus('error', result.error);
    return;
  }
  applyWords(result.words, result.summary, result.warnings);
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
  setStatus('success', 'Cleared imported lyrics.');
};

const errorMessage = (err: unknown, fallback: string): string =>
  err instanceof Error ? err.message : fallback;

const fetchLookup = async () => {
  if (!SESSION_MODE || !fetchTitle.value.trim()) return;
  fetching.value = 'lookup';
  status.value = null;
  try {
    const result = await postSessionLyricsFetch({
      source: 'auto',
      title: fetchTitle.value.trim(),
      artist: fetchArtist.value.trim() || undefined,
      durationSeconds: audioStore.duration > 0 ? audioStore.duration : undefined,
    });
    if (result.words.length > 0) {
      const count = result.wordCount;
      applyWords(
        result.words,
        result.message || `${count} word${count === 1 ? '' : 's'} from ${result.source}`,
        result.warnings,
      );
      return;
    }
    setStatus(
      'info',
      result.message ||
        'No synced lyrics found. Try Transcribe with Whisper (if installed) or import a file.',
      result.whisperHint ? [result.whisperHint] : result.warnings,
    );
  } catch (err) {
    setStatus('error', errorMessage(err, 'Could not fetch lyrics.'));
  } finally {
    fetching.value = null;
  }
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const WHISPER_POLL_MS = 2000;
const WHISPER_TIMEOUT_MS = 15 * 60 * 1000;

const pollWhisperJob = async (jobId: string): Promise<void> => {
  const deadline = Date.now() + WHISPER_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(WHISPER_POLL_MS);
    const job = await fetchSessionLyricsJob(jobId);

    if (job.status === 'queued' || job.status === 'running') {
      whisperProgress.value = job.message || job.status;
      setStatus('info', job.message || `Whisper ${job.status}…`);
      continue;
    }

    if (job.status === 'done' && job.words && job.words.length > 0) {
      applyWords(
        job.words,
        job.message || `${job.words.length} words from Whisper`,
        job.warnings || [],
      );
      return;
    }

    throw new Error(job.message || 'Whisper job failed.');
  }
  throw new Error('Whisper job timed out waiting for a result.');
};

const fetchWhisper = async () => {
  if (!SESSION_MODE || !audioStore.audioFile) return;
  fetching.value = 'whisper';
  whisperProgress.value = 'Starting…';
  setStatus('info', 'Whisper job started on the HA host…');
  try {
    const started = await postSessionLyricsWhisper(audioStore.audioFile);
    await pollWhisperJob(started.jobId);
  } catch (err) {
    setStatus('error', errorMessage(err, 'Whisper transcription failed.'));
  } finally {
    fetching.value = null;
    whisperProgress.value = 'Transcribing…';
  }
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

.lyrics-status.info {
  background: rgba(102, 126, 234, 0.12);
  color: #c5cdf8;
}

.fetch-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border-radius: 8px;
  background: rgba(0, 0, 0, 0.18);
  border: 1px solid rgba(255, 255, 255, 0.08);
}

.fetch-box label {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: #c8d0e0;
}

.fetch-box input {
  background: rgba(0, 0, 0, 0.25);
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 6px;
  color: #e8e8e8;
  padding: 6px 8px;
  font-size: 13px;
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
