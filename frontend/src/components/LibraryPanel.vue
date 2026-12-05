<template>
  <div class="panel-page">
    <header class="panel-header">
      <h2>Library</h2>
      <p>Shows stored in Home Assistant under <code>config/hacls/library/</code>. IndexedDB remains an optional offline cache.</p>
    </header>

    <div class="toolbar">
      <button class="secondary" :disabled="loading" @click="refresh">↻ Refresh</button>
      <button
        :disabled="!canUploadCurrent || uploading"
        title="Upload the current designer show to the HA library"
        @click="uploadCurrent"
      >
        {{ uploading ? 'Uploading…' : '⬆ Upload to HA library' }}
      </button>
      <button class="secondary" :disabled="!canCacheCurrent" @click="cacheLocal">💾 Cache in this browser</button>
    </div>

    <p v-if="status" class="status" :class="status.kind" role="status">{{ status.message }}</p>
    <p v-if="!SESSION_MODE" class="hint">HA library APIs require the HACLS panel build. Standalone Designer uses IndexedDB only.</p>

    <p v-if="loading" class="muted">Loading library…</p>
    <p v-else-if="shows.length === 0" class="muted">No shows in the HA library yet. Save or upload one from the Designer.</p>
    <ul v-else class="show-list">
      <li v-for="show in shows" :key="show.id" class="show-row">
        <div class="row-main">
          <strong>{{ show.name }}</strong>
          <span v-if="show.kind === 'legacy_stub'" class="stub-label">Imported from HA — no light timeline yet</span>
          <span class="meta">
            {{ show.id }}
            <template v-if="show.duration"> · {{ formatDuration(show.duration) }}</template>
            <template v-if="show.updatedAt"> · {{ formatDate(show.updatedAt) }}</template>
          </span>
        </div>
        <div class="row-actions">
          <button class="small" :disabled="busy" @click="openShow(show.id)">Open</button>
          <button class="small danger" :disabled="busy" @click="removeShow(show)">Delete</button>
        </div>
      </li>
    </ul>

    <section v-if="localShows.length > 0" class="local-cache">
      <h3>Browser cache (IndexedDB)</h3>
      <ul class="show-list">
        <li v-for="show in localShows" :key="show.id" class="show-row">
          <div class="row-main">
            <strong>{{ show.name }}</strong>
            <span class="meta">local · {{ formatDate(show.updatedAt) }}</span>
          </div>
          <div class="row-actions">
            <button class="small secondary" :disabled="busy" @click="openLocal(show)">Open</button>
            <button class="small" :disabled="busy || !SESSION_MODE" @click="uploadLocal(show)">Upload to HA</button>
          </div>
        </li>
      </ul>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import {
  SESSION_MODE,
  deleteSessionLibraryShow,
  fetchSessionLibrary,
  fetchSessionLibraryShow,
  putSessionLibraryAudio,
  putSessionLibraryShow,
  type SessionLibraryShowSummary,
} from '../services/haSessionApi';
import { showLibraryService, showLibraryState, type SavedShow } from '../services/showLibraryService';
import { normalizeShow } from '../services/showNormalize';
import { useAudioStore } from '../stores/audioStore';

const emit = defineEmits<{ (e: 'opened'): void }>();

const audioStore = useAudioStore();
const loading = ref(false);
const busy = ref(false);
const uploading = ref(false);
const shows = ref<SessionLibraryShowSummary[]>([]);
const localShows = ref<SavedShow[]>([]);
const status = ref<{ kind: 'success' | 'error' | 'info'; message: string } | null>(null);

const canUploadCurrent = computed(() => SESSION_MODE && !!audioStore.analysisResult);
const canCacheCurrent = computed(() => !!audioStore.analysisResult);

const formatDuration = (sec: number) => {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

const formatDate = (iso: string) => {
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
};

const setStatus = (kind: 'success' | 'error' | 'info', message: string) => {
  status.value = { kind, message };
};

const refresh = async () => {
  loading.value = true;
  try {
    if (SESSION_MODE) {
      const index = await fetchSessionLibrary();
      shows.value = index.shows.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
    } else {
      shows.value = [];
    }
    localShows.value = await showLibraryService.listShows().catch(() => []);
  } catch (err) {
    setStatus('error', err instanceof Error ? err.message : 'Could not load the library.');
  } finally {
    loading.value = false;
  }
};

const openShow = async (id: string) => {
  busy.value = true;
  try {
    const raw = await fetchSessionLibraryShow(id);
    const show = normalizeShow(raw);
    showLibraryService.loadShowIntoDesigner(show);
    // Optional offline cache
    await showLibraryService.saveShow(show).catch(() => undefined);
    setStatus('success', `Opened “${show.name}” from the HA library.`);
    emit('opened');
  } catch (err) {
    setStatus('error', err instanceof Error ? err.message : 'Could not open the show.');
  } finally {
    busy.value = false;
  }
};

const openLocal = (show: SavedShow) => {
  showLibraryService.loadShowIntoDesigner(show);
  setStatus('success', `Opened “${show.name}” from this browser.`);
  emit('opened');
};

const uploadShowRecord = async (show: SavedShow) => {
  await putSessionLibraryShow(show.id, show as unknown as Record<string, unknown>);
  const file = audioStore.audioFile;
  if (file && show.audioFileName) {
    try {
      await putSessionLibraryAudio(show.audioFileName, file);
    } catch {
      // audio endpoint may 404 during merge; show JSON still saved
    }
  }
};

const uploadCurrent = async () => {
  uploading.value = true;
  try {
    const show = showLibraryService.buildCurrentShow();
    await uploadShowRecord(show);
    await showLibraryService.saveShow(show).catch(() => undefined);
    showLibraryState.currentShowId = show.id;
    setStatus('success', `Uploaded “${show.name}” to the HA library.`);
    await refresh();
  } catch (err) {
    setStatus('error', err instanceof Error ? err.message : 'Upload failed.');
  } finally {
    uploading.value = false;
  }
};

const uploadLocal = async (show: SavedShow) => {
  busy.value = true;
  try {
    await putSessionLibraryShow(show.id, show as unknown as Record<string, unknown>);
    setStatus('success', `Uploaded “${show.name}” to the HA library.`);
    await refresh();
  } catch (err) {
    setStatus('error', err instanceof Error ? err.message : 'Upload failed.');
  } finally {
    busy.value = false;
  }
};

const cacheLocal = async () => {
  try {
    const saved = await showLibraryService.saveCurrentShow();
    setStatus('success', `Cached “${saved.name}” in this browser.`);
    await refresh();
  } catch (err) {
    setStatus('error', err instanceof Error ? err.message : 'Could not cache locally.');
  }
};

const removeShow = async (show: SessionLibraryShowSummary) => {
  if (!confirm(`Delete “${show.name}” from the HA library?`)) return;
  busy.value = true;
  try {
    await deleteSessionLibraryShow(show.id);
    setStatus('success', `Deleted “${show.name}”.`);
    await refresh();
  } catch (err) {
    setStatus('error', err instanceof Error ? err.message : 'Could not delete the show.');
  } finally {
    busy.value = false;
  }
};

onMounted(() => {
  void refresh();
});
</script>

<style scoped>
.panel-page {
  max-width: 960px;
  margin: 0 auto;
  padding: 24px 16px 40px;
}
.panel-header h2 {
  margin-bottom: 6px;
}
.panel-header p {
  color: #a0a0a0;
  font-size: 14px;
  margin-bottom: 20px;
}
.toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-bottom: 16px;
}
.status {
  margin-bottom: 12px;
  font-size: 13px;
}
.status.success {
  color: #8ff0b6;
}
.status.error {
  color: #ffb4ac;
}
.status.info {
  color: #a8c4ff;
}
.hint,
.muted {
  color: #a0a0a0;
  font-size: 13px;
  margin-bottom: 12px;
}
.show-list {
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.show-row {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 14px;
  background: rgba(255, 255, 255, 0.04);
  border: 1px solid rgba(255, 255, 255, 0.08);
  border-radius: 8px;
}
.row-main {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.stub-label {
  align-self: flex-start;
  font-size: 11px;
  color: #8a9bb0;
  letter-spacing: 0.02em;
}
.meta {
  color: #8a8a8a;
  font-size: 12px;
}
.row-actions {
  display: flex;
  gap: 8px;
  align-items: center;
}
button.small {
  padding: 6px 12px;
  font-size: 13px;
}
.local-cache {
  margin-top: 28px;
}
.local-cache h3 {
  font-size: 16px;
  margin-bottom: 10px;
}
code {
  font-size: 12px;
  color: #c8d0e0;
}
</style>
