<template>
  <div class="card show-loader">
    <h3>📂 Load Saved Show, Cached Song, or Home Assistant Script (No Re-Analysis)</h3>
    <div class="loader-tabs" role="tablist" aria-label="Load source">
      <button
        v-for="tab in tabs"
        :key="tab.id"
        role="tab"
        :aria-selected="activeTab === tab.id"
        :class="{ active: activeTab === tab.id }"
        @click="selectTab(tab.id)"
      >
        {{ tab.label }}
      </button>
    </div>

    <div v-if="haLoad" class="loader-status info" role="status">
      <div>
        <template v-if="haLoad.cancelling">Cancelling: no more reads will be sent. Waiting for the read in progress (up to {{ READ_TIMEOUT_SECONDS }} s)…</template>
        <template v-else-if="haLoad.current === 0">
          {{ haLoad.readTotal === 0 ? `Loading “${haLoad.title}” from the cache…` : `Starting to read “${haLoad.title}” from Home Assistant…` }}
        </template>
        <template v-else-if="haLoad.readTotal === 0">Loading from the cache… {{ formatElapsed(nowMs - haLoad.startedAt) }}</template>
        <template v-else-if="haLoad.cachedTotal > 0">
          {{ haLoad.cachedTotal }} cached,
          {{ haLoad.readCurrent === 0 ? `${haLoad.readTotal} to read` : `reading ${haLoad.readCurrent} of ${haLoad.readTotal}` }}…
          {{ formatElapsed(nowMs - haLoad.startedAt) }}
        </template>
        <template v-else>Reading {{ haLoad.readCurrent }} of {{ haLoad.readTotal }}… {{ formatElapsed(nowMs - haLoad.startedAt) }}</template>
      </div>
      <div v-if="haLoad.readTotal > 0" class="loader-note">
        Home Assistant is slow at reading scripts (about 9 s per script, one at a time), so this takes {{ estimateReadTime(haLoad.readTotal) }}.
        Each script is kept in this browser as soon as it is read, so cancelling does not lose it. Please keep this page open.
      </div>
      <button class="small secondary" :disabled="haLoad.cancelling" @click="cancelHaLoad">Cancel</button>
    </div>

    <div v-if="status" class="loader-status" :class="status.kind" :role="status.kind === 'error' ? 'alert' : 'status'">
      <div>{{ status.message }}</div>
      <ul v-if="status.details?.length" class="loader-details">
        <li v-for="detail in status.details" :key="detail">{{ detail }}</li>
      </ul>
    </div>

    <!-- Saved shows & cached songs -->
    <section v-if="activeTab === 'saved'" class="loader-section">
      <div class="loader-actions">
        <label class="file-button secondary">
          📥 Import .lightshow.json
          <input type="file" accept=".json,.lightshow.json,application/json" @change="onImportShowFile" />
        </label>
        <button class="secondary" :disabled="libraryLoading" @click="refreshLibrary">↻ Refresh</button>
      </div>
      <p v-if="libraryLoading" class="loader-muted">Loading saved shows…</p>
      <p v-else-if="libraryError" class="loader-error">{{ libraryError }}</p>
      <p v-else-if="shows.length === 0" class="loader-muted">
        No saved shows yet. Analyze a song once (it is cached here automatically), or use “💾 Save Show”.
      </p>
      <ul v-else class="loader-list">
        <li v-for="show in shows" :key="show.id" class="loader-row">
          <div class="row-main">
            <strong class="row-title">{{ show.name }}</strong>
            <span class="row-meta">
              {{ formatDuration(show.duration) }} · {{ show.bpm }} BPM ·
              {{ show.effects.length > 0 ? `${show.effects.length} effects, ${show.lights.length} lights` : 'analysis only' }}
              · {{ formatDate(show.updatedAt) }}
            </span>
          </div>
          <div class="row-actions">
            <button class="small" :disabled="busy" @click="loadSaved(show)">Load</button>
            <button class="small secondary" @click="exportSaved(show)">📤 Export</button>
            <button class="small danger" :disabled="busy" @click="deleteSaved(show)">Delete</button>
          </div>
        </li>
      </ul>
    </section>

    <!-- Home Assistant -->
    <section v-else-if="activeTab === 'ha'" class="loader-section">
      <div v-if="!haConfigured" class="loader-muted">
        <p>Connect to Home Assistant to list your existing light show scripts. Nothing is changed in HA; scripts are only read.</p>
        <button @click="showHaModal = true">⚙️ Connect to Home Assistant</button>
      </div>
      <template v-else>
        <div class="loader-actions">
          <button class="secondary" :disabled="haLoading || busy" @click="refreshHaShows">↻ Refresh from HA</button>
          <button class="secondary" @click="showHaModal = true">⚙️ HA Connection</button>
        </div>
        <p v-if="!busy && lockNote" class="loader-muted loader-warn" role="status">{{ lockNote }}</p>
        <p v-if="haLoading" class="loader-muted">Reading scripts from Home Assistant…</p>
        <p v-else-if="haError" class="loader-error">{{ haError }}</p>
        <p v-else-if="haShows.length === 0" class="loader-muted">No light show scripts found (looking for “… Light Show” and “… Light Show (Coordinator)”).</p>
        <ul v-else class="loader-list">
          <li v-for="group in haShows" :key="group.key" class="loader-row">
            <div class="row-main">
              <strong class="row-title">{{ group.title }}</strong>
              <span class="row-meta">{{ describeGroup(group) }} · {{ cacheLine(group) }}</span>
            </div>
            <div class="row-actions">
              <button class="small" :disabled="busy || locked" @click="loadHaShow(group)">
                {{ loadingKey === group.key ? 'Loading…' : 'Load into Designer' }}
              </button>
              <button
                v-if="cacheInfo(group).cached > 0"
                class="small secondary"
                :disabled="busy || locked"
                :title="`Read all ${cacheInfo(group).total} scripts of this show from Home Assistant again (${estimateReadTime(cacheInfo(group).total)}) and replace the cached copies`"
                @click="loadHaShow(group, true)"
              >
                Re-read from HA
              </button>
            </div>
          </li>
        </ul>
        <p v-if="cachedScriptCount > 0" class="loader-muted loader-fine">
          Cached scripts are not refreshed automatically: if you edited a script in Home Assistant, use “Re-read from HA” on that show.
          <button class="link-button" :disabled="busy" @click="clearCachedScripts">Clear cached scripts ({{ cachedScriptCount }})</button>
        </p>
        <p v-if="cacheNote" class="loader-muted loader-fine" role="status">{{ cacheNote }}</p>
      </template>
    </section>

    <!-- YAML -->
    <section v-else class="loader-section">
      <div class="loader-actions">
        <label class="file-button secondary">
          📄 Choose .yaml / .yml
          <input type="file" accept=".yaml,.yml,text/yaml,text/plain" @change="onYamlFile" />
        </label>
      </div>
      <textarea
        v-model="yamlText"
        class="yaml-input"
        rows="8"
        spellcheck="false"
        placeholder="Paste one script, or a coordinator plus its per-light scripts (alias: … sequence: …)"
      ></textarea>
      <button :disabled="busy || !yamlText.trim()" @click="loadYaml">Parse &amp; Load into Designer</button>
    </section>

    <HaConnectionModal v-if="showHaModal" @close="showHaModal = false" @saved="onHaSaved" />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import HaConnectionModal from './HaConnectionModal.vue';
import { homeAssistantService, type GroupedShow } from '../services/homeAssistantService';
import { showLibraryService, showLibraryState, type SavedShow } from '../services/showLibraryService';
import { applyParsedShow, fetchGroupedShow, parseYamlShow, ShowLoadCancelled, type ImportSummary } from '../services/showImportService';
import { formatAge, scriptConfigCache } from '../services/scriptConfigCache';
import { useReadLockStatus } from '../composables/useReadLockStatus';
import { READ_TIMEOUT_SECONDS, STEP_LOAD, estimateReadTime, formatElapsed, readLockBlockReason, startReadJob, type ReadJob } from '../services/scriptReadPolicy';
import { showScriptIds } from '../services/showLightScanner';
import { useLightsStore } from '../stores/lightsStore';
import { useTimelineStore } from '../stores/timelineStore';

type TabId = 'saved' | 'ha' | 'yaml';

const emit = defineEmits<{ (e: 'loaded', message: string): void }>();

const tabs: Array<{ id: TabId; label: string }> = [
  { id: 'saved', label: '💾 Saved Shows & Cached Songs' },
  { id: 'ha', label: '🏠 Import from Home Assistant' },
  { id: 'yaml', label: '📋 Paste / Upload Script YAML' }
];

const MAX_YAML_BYTES = 5 * 1024 * 1024;

const timelineStore = useTimelineStore();
const lightsStore = useLightsStore();
const activeTab = ref<TabId>('saved');
const status = ref<{ kind: 'success' | 'warning' | 'error' | 'info'; message: string; details?: string[] } | null>(null);
const busy = ref(false);

const shows = ref<SavedShow[]>([]);
const libraryLoading = ref(false);
const libraryError = ref('');

const haConfigured = ref(false);
const haShows = ref<GroupedShow[]>([]);
const haLoading = ref(false);
const haError = ref('');
const haLoaded = ref(false);
const loadingKey = ref<string | null>(null);
const showHaModal = ref(false);

/**
 * Progress of the one Home Assistant load that may be running (reads are slow: about 9 s each). `current` / `total`
 * count every script; `readCurrent` / `readTotal` count only the ones that need a real read, `cachedTotal` the cached ones.
 */
const haLoad = ref<{
  title: string;
  current: number;
  total: number;
  cachedTotal: number;
  readCurrent: number;
  readTotal: number;
  startedAt: number;
  cancelling: boolean;
} | null>(null);
const nowMs = ref(Date.now());
let loadJob: ReadJob | null = null;
const { locked, cooldownText, busyLabel } = useReadLockStatus();
/** Why Home Assistant reads are closed right now when it is not this panel's own load. */
const lockNote = computed(() => cooldownText.value || (busyLabel.value ? `Home Assistant is still being read for ${busyLabel.value}. Wait for that to finish first.` : ''));
let tick: ReturnType<typeof setInterval> | undefined;

// The script config cache lives outside Vue; `cacheRevision` makes the rows re-render when it changes (and, every minute, their ages).
const cacheRevision = ref(0);
let unsubscribeCache: (() => void) | undefined;
let ageTimer: ReturnType<typeof setInterval> | undefined;

const cacheInfo = (group: GroupedShow) => {
  void cacheRevision.value;
  return scriptConfigCache.statusFor(showScriptIds(group));
};

/** How many reads a load of this show needs: only the scripts that are not cached (all of them when forced). */
const plannedReads = (group: GroupedShow, force = false): number => {
  const info = cacheInfo(group);
  return force ? info.total : info.total - info.cached;
};

const cacheLine = (group: GroupedShow): string => {
  const info = cacheInfo(group);
  if (info.total > 0 && info.cached === info.total && info.oldestAt !== undefined) {
    return `Cached, read ${formatAge(Date.now() - info.oldestAt)}`;
  }
  if (info.cached > 0) return `${info.cached} of ${info.total} cached · the rest take ${estimateReadTime(info.total - info.cached)} to read`;
  return `reads take ${estimateReadTime(info.total)}`;
};

const cachedScriptCount = computed(() => {
  void cacheRevision.value;
  return scriptConfigCache.size;
});
const cacheNote = computed(() => {
  void cacheRevision.value;
  return scriptConfigCache.note;
});

const clearCachedScripts = async () => {
  if (busy.value) return;
  const count = scriptConfigCache.size;
  if (!confirm(`Forget the ${count} cached script${count === 1 ? '' : 's'} in this browser? The next load will read them from Home Assistant again (about 9 s each).`)) return;
  await scriptConfigCache.clear();
  status.value = { kind: 'info', message: 'Cached scripts cleared. The next load reads from Home Assistant.' };
};

/** Another tab may have changed the cache; look again when this one is shown. */
const refreshCache = () => void scriptConfigCache.refresh().then(() => { cacheRevision.value += 1; });

const yamlText = ref('');

const formatDuration = (seconds: number): string => {
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${secs.toString().padStart(2, '0')}`;
};

const formatDate = (iso: string): string => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString();
};

const describeGroup = (group: GroupedShow): string => {
  if (group.coordinator || group.partScripts.length > 0) {
    const parts = group.partScripts.length;
    return `${group.coordinator ? 'Coordinator + ' : ''}${parts} per-light script${parts === 1 ? '' : 's'}`;
  }
  return 'Single script';
};

const readHaConfigured = (): boolean => {
  const config = homeAssistantService.loadConfigFromStorage();
  // Session mode (HACLS panel) has empty url/token on purpose — the browser already has HA login.
  if (config?.session === true) {
    homeAssistantService.initializeSession();
    return true;
  }
  const ok = !!config?.url && !!config?.token;
  if (ok && config) homeAssistantService.initialize(config);
  return ok;
};

/** Saved shows replace the lights too; HA/YAML imports replace the timeline and add missing lights. */
const confirmReplace = (showName: string, replacesLights: boolean): boolean => {
  const losesLights = replacesLights && lightsStore.lights.length > 0;
  if (timelineStore.effects.length === 0 && !losesLights) return true;
  return confirm(
    replacesLights
      ? `Replace current lights and timeline with '${showName}'? Unsaved edits will be lost.`
      : `Replace the current timeline with '${showName}'? Missing lights will be added; unsaved timeline edits will be lost.`
  );
};

const report = (summary: ImportSummary, incomplete = false, extraDetails: string[] = []) => {
  const analysis = summary.analysis === 'cached'
    ? 'cached analysis from your library'
    : summary.analysis === 'kept'
      ? 'the analysis already loaded'
      : 'a placeholder beat grid (attach the MP3 for playback)';
  const message = `Loaded “${summary.title}”: ${summary.effectCount} effects on ${summary.lightCount} lights (${formatDuration(summary.duration)}), using ${analysis}.`;
  const details = [
    ...(summary.newLightCount > 0 ? [`${summary.newLightCount} new light${summary.newLightCount === 1 ? '' : 's'} added to Step 2.`] : []),
    ...extraDetails,
    ...summary.warnings
  ];
  status.value = { kind: incomplete ? 'warning' : 'success', message, details };
  emit('loaded', message);
};

const refreshLibrary = async () => {
  libraryLoading.value = true;
  libraryError.value = '';
  try {
    shows.value = await showLibraryService.listShows();
  } catch (error) {
    libraryError.value = error instanceof Error ? error.message : 'Could not read the show library.';
  } finally {
    libraryLoading.value = false;
  }
};

const loadSaved = (show: SavedShow) => {
  if (!confirmReplace(show.name, show.lights.length > 0)) return;
  try {
    showLibraryService.loadShowIntoDesigner(show);
    const message = show.effects.length > 0
      ? `Loaded “${show.name}” with ${show.effects.length} effects and ${show.lights.length} lights. No re-analysis needed.`
      : `Loaded cached analysis for “${show.name}”. No re-analysis needed.`;
    status.value = { kind: 'success', message };
    emit('loaded', message);
  } catch (error) {
    status.value = { kind: 'error', message: error instanceof Error ? error.message : 'Could not load the show.' };
  }
};

const exportSaved = (show: SavedShow) => {
  showLibraryService.exportShowFile(show);
};

const deleteSaved = async (show: SavedShow) => {
  if (!confirm(`Delete “${show.name}” from this browser's show library?`)) return;
  try {
    await showLibraryService.deleteShow(show.id);
    await refreshLibrary();
  } catch (error) {
    status.value = { kind: 'error', message: error instanceof Error ? error.message : 'Could not delete the show.' };
  }
};

const onImportShowFile = async (event: Event) => {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  try {
    const show = await showLibraryService.importShowFile(file);
    await refreshLibrary();
    status.value = { kind: 'success', message: `Imported “${show.name}” into the library. Click Load to open it.` };
  } catch (error) {
    status.value = { kind: 'error', message: error instanceof Error ? error.message : 'Could not import that file.' };
  }
};

const refreshHaShows = async () => {
  haLoading.value = true;
  haError.value = '';
  try {
    if (!readHaConfigured()) throw new Error('Home Assistant is not configured.');
    haShows.value = await homeAssistantService.listGroupedShows();
    haLoaded.value = true;
  } catch (error) {
    haError.value = error instanceof Error ? error.message : 'Could not read scripts from Home Assistant.';
  } finally {
    haLoading.value = false;
  }
};

const cancelHaLoad = () => {
  if (!loadJob || loadJob.signal.aborted) return;
  loadJob.cancel('user');
  if (haLoad.value) haLoad.value.cancelling = true;
};

/** `force`: read every script of this show from Home Assistant again and replace the cached copies. */
const loadHaShow = async (group: GroupedShow, force = false) => {
  if (busy.value) return;
  // Check the read lock first, so the user is not asked to confirm a replace that cannot start.
  const blocked = readLockBlockReason();
  if (blocked) {
    status.value = { kind: 'error', message: blocked };
    return;
  }
  if (!confirmReplace(group.title, false)) return;
  const job = startReadJob(`loading “${group.title}”`, STEP_LOAD);
  loadJob = job;
  // Cancelled by the user, by leaving this step or by Start Over: say so while the read in flight finishes.
  job.signal.addEventListener('abort', () => { if (haLoad.value) haLoad.value.cancelling = true; });
  busy.value = true;
  loadingKey.value = group.key;
  status.value = null;
  // Look at the shared cache again first (another tab may have changed it), so the plan below matches what the load will do.
  await scriptConfigCache.refresh();
  cacheRevision.value += 1;
  const total = showScriptIds(group).length;
  const reads = plannedReads(group, force);
  nowMs.value = Date.now();
  haLoad.value = { title: group.title, current: 0, total, cachedTotal: total - reads, readCurrent: 0, readTotal: reads, startedAt: nowMs.value, cancelling: false };
  tick = setInterval(() => { nowMs.value = Date.now(); }, 1000);
  try {
    const { parsed, incomplete, cachedScripts, oldestCachedAt } = await fetchGroupedShow(group, {
      job,
      force,
      onProgress: ({ current, total: planned, cachedTotal, readCurrent, readTotal }) => {
        if (haLoad.value) {
          haLoad.value.current = current;
          haLoad.value.total = planned;
          haLoad.value.cachedTotal = cachedTotal;
          haLoad.value.readCurrent = readCurrent;
          haLoad.value.readTotal = readTotal;
        }
      }
    });
    // A load that finished after the user left this step or started over is discarded, never applied.
    if (job.signal.aborted) throw new ShowLoadCancelled(0, job.cancelReason);
    const fromCache = cachedScripts > 0 && oldestCachedAt !== undefined
      ? [`${cachedScripts} script${cachedScripts === 1 ? '' : 's'} came from this browser's cache (read ${formatAge(Date.now() - oldestCachedAt)}). Edits made in Home Assistant since then are not in it; use “Re-read from HA” to pick them up.`]
      : [];
    report(await applyParsedShow(parsed, group.title), incomplete, fromCache);
  } catch (error) {
    status.value = error instanceof ShowLoadCancelled
      ? { kind: 'info', message: error.message }
      : { kind: 'error', message: error instanceof Error ? error.message : 'Could not load the show.' };
  } finally {
    if (tick) clearInterval(tick);
    tick = undefined;
    job.release();
    loadJob = null;
    haLoad.value = null;
    busy.value = false;
    loadingKey.value = null;
  }
};

const onHaSaved = () => {
  showHaModal.value = false;
  haConfigured.value = readHaConfigured();
  if (haConfigured.value) void refreshHaShows();
};

const onYamlFile = async (event: Event) => {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  if (file.size > MAX_YAML_BYTES) {
    status.value = { kind: 'error', message: 'That YAML file is too large (max 5 MB).' };
    return;
  }
  yamlText.value = await file.text();
};

const loadYaml = async () => {
  let parsed: ReturnType<typeof parseYamlShow>;
  try {
    parsed = parseYamlShow(yamlText.value);
  } catch (error) {
    status.value = { kind: 'error', message: error instanceof Error ? error.message : 'Could not parse that YAML.' };
    return;
  }
  if (!confirmReplace(parsed.alias, false)) return;
  busy.value = true;
  try {
    report(await applyParsedShow(parsed));
  } catch (error) {
    status.value = { kind: 'error', message: error instanceof Error ? error.message : 'Could not parse that YAML.' };
  } finally {
    busy.value = false;
  }
};

const selectTab = (tab: TabId) => {
  activeTab.value = tab;
  if (!busy.value) status.value = null;
  if (tab === 'ha') {
    haConfigured.value = readHaConfigured();
    if (haConfigured.value && !haLoaded.value && !haLoading.value) void refreshHaShows();
  }
};

watch(() => showLibraryState.revision, () => void refreshLibrary());

const onWindowFocus = () => {
  if (!busy.value) refreshCache();
};

onMounted(() => {
  haConfigured.value = readHaConfigured();
  void refreshLibrary();
  unsubscribeCache = scriptConfigCache.subscribe(() => { cacheRevision.value += 1; });
  refreshCache();
  ageTimer = setInterval(() => { cacheRevision.value += 1; }, 60_000);
  window.addEventListener('focus', onWindowFocus);
});

onUnmounted(() => {
  loadJob?.cancel('unmounted');
  if (tick) clearInterval(tick);
  if (ageTimer) clearInterval(ageTimer);
  unsubscribeCache?.();
  window.removeEventListener('focus', onWindowFocus);
});
</script>

<style scoped>
.show-loader {
  margin-top: 24px;
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
}

.show-loader h3 {
  margin-bottom: 16px;
  font-size: 18px;
  line-height: 1.4;
}

.loader-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 4px;
  margin-bottom: 16px;
  background: rgba(255, 255, 255, 0.04);
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 10px;
}

.loader-tabs button {
  flex: 1 1 160px;
  min-width: 0;
  background: transparent;
  color: #a0a0a0;
  padding: 8px 10px;
  font-size: 13px;
  white-space: normal;
}

.loader-tabs button:hover {
  transform: none;
  box-shadow: none;
  color: #e8e8e8;
}

.loader-tabs button.active {
  background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
  color: #fff;
}

.loader-section {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.loader-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.loader-muted {
  color: #a0a0a0;
  font-size: 14px;
  line-height: 1.5;
}

.loader-muted p {
  margin-bottom: 10px;
}

.loader-error {
  color: #ff9d9d;
  font-size: 14px;
}

.loader-status {
  overflow-wrap: anywhere;
  margin-bottom: 14px;
  padding: 10px 12px;
  border-radius: 6px;
  font-size: 14px;
  line-height: 1.5;
}

.loader-status.success {
  background: rgba(46, 204, 113, 0.1);
  border: 1px solid rgba(46, 204, 113, 0.3);
  color: #8ff0b6;
}

.loader-status.warning {
  background: rgba(245, 158, 11, 0.1);
  border: 1px solid rgba(245, 158, 11, 0.35);
  color: #fde68a;
}

.loader-warn {
  color: #fde68a;
}

.loader-status.error {
  background: rgba(231, 76, 60, 0.1);
  border: 1px solid rgba(231, 76, 60, 0.3);
  color: #ffb4ac;
}

.loader-status.info {
  background: rgba(102, 126, 234, 0.1);
  border: 1px solid rgba(102, 126, 234, 0.3);
  color: #c8d0ff;
}

.loader-note {
  margin: 6px 0 8px;
  font-size: 12px;
  opacity: 0.85;
}

.loader-details {
  margin: 6px 0 0 18px;
  font-size: 12px;
}

.loader-list {
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 360px;
  overflow-y: auto;
  padding: 0;
  margin: 0;
}

.loader-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  padding: 10px 12px;
  background: rgba(255, 255, 255, 0.03);
  border: 1px solid rgba(255, 255, 255, 0.08);
  border-radius: 8px;
}

.row-main {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1 1 220px;
}

.row-title {
  overflow-wrap: anywhere;
}

.row-meta {
  color: #a0a0a0;
  font-size: 12px;
}

.loader-fine {
  font-size: 12px;
  margin: 0;
}

.link-button {
  display: inline;
  padding: 0;
  margin-left: 6px;
  background: none;
  border: none;
  box-shadow: none;
  color: #a0a0a0;
  font-size: 12px;
  text-decoration: underline;
  cursor: pointer;
}

.link-button:hover:not(:disabled) {
  color: #e8e8e8;
  transform: none;
  box-shadow: none;
}

.link-button:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.row-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

button.small {
  padding: 6px 12px;
  font-size: 12px;
}

.file-button {
  display: inline-flex;
  align-items: center;
  position: relative;
  overflow: hidden;
  padding: 8px 14px;
  border-radius: 6px;
  cursor: pointer;
  background: #2c3e50;
  color: #fff;
  font-size: 13px;
  font-weight: 500;
}

.file-button:hover {
  background: #34495e;
}

.file-button input {
  position: absolute;
  inset: 0;
  opacity: 0;
  cursor: pointer;
}

.yaml-input {
  width: 100%;
  box-sizing: border-box;
  font-family: 'Courier New', monospace;
  font-size: 12px;
  background: rgba(0, 0, 0, 0.35);
  color: #e8e8e8;
  border: 1px solid rgba(255, 255, 255, 0.15);
  border-radius: 6px;
  padding: 10px;
  resize: vertical;
}
</style>
