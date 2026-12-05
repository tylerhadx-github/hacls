<template>
  <div class="scan-panel">
    <strong class="scan-title">🎬 Select lights used by my shows</strong>

    <p v-if="listLoading" class="scan-help">Reading the show list from Home Assistant…</p>
    <p v-else-if="listError" class="scan-help scan-error" role="alert">{{ listError }}</p>
    <template v-else-if="shows.length">
      <div class="scan-row">
        <select v-model="selectedKey" :disabled="running" aria-label="Show to scan">
          <option v-for="show in shows" :key="show.key" :value="show.key">
            {{ show.title }} ({{ readsFor(show) }} script{{ readsFor(show) === 1 ? '' : 's' }})
          </option>
        </select>
        <button class="secondary" :disabled="scanDisabled || !selectedShow" :title="SHOW_HEURISTIC_TEXT + ' ' + FOLLOW_TEXT" @click="scanSelected">
          Scan this show
        </button>
      </div>
      <p v-if="selectedShow" class="scan-help">
        Reads {{ readsFor(selectedShow) }} script{{ readsFor(selectedShow) === 1 ? '' : 's' }} one at a time, {{ estimateReadTime(readsFor(selectedShow)) }}
        (Home Assistant takes about {{ SECONDS_PER_READ }} s per script). Read-only.
      </p>
    </template>
    <p v-else class="scan-help">No light show scripts were found in Home Assistant.</p>

    <div class="scan-row">
      <button class="secondary small" :disabled="scanDisabled || listLoading || scanAllPending" @click="scanAll">Scan all shows…</button>
      <button v-if="cache" class="secondary small" :disabled="running" @click="useLastResult">Use last result</button>
      <button v-if="cache" class="secondary small" :disabled="running" title="Forget the saved scan in this browser. Your current ticks stay as they are." @click="clearSaved">Clear saved scan</button>
    </div>
    <p v-if="cacheInfo" class="scan-help">
      Last scanned {{ cacheInfo.when }}, {{ cacheInfo.scope }}. {{ cacheInfo.scripts }} script{{ cacheInfo.scripts === 1 ? '' : 's' }} saved in this browser.
    </p>

    <p v-if="!running && lockNote" class="scan-help scan-warn" role="status">{{ lockNote }}</p>

    <div v-if="running" class="scan-progress" role="status">
      <span v-if="cancelling">Cancelling: no more reads will be sent. Waiting for the read in progress (up to {{ READ_TIMEOUT_SECONDS }} s); Home Assistant may still finish it…</span>
      <span v-else>Reading {{ progress.done + 1 > progress.total ? progress.total : progress.done + 1 }} of {{ progress.total }}… {{ formatElapsed(nowMs - startedAt) }}</span>
      <button class="secondary small" :disabled="cancelling" @click="cancelScan">Cancel</button>
    </div>
    <p v-if="message" class="scan-help" :class="{ 'scan-error': failed, 'scan-warn': warned }" :role="failed ? 'alert' : 'status'">{{ message }}</p>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { installation } from '../services/installation';
import { describeShowWindow } from '../services/installationSettings';
import { useReadLockStatus } from '../composables/useReadLockStatus';
import { groupShowScripts, homeAssistantService, type GroupedShow, type HomeAssistantScript } from '../services/homeAssistantService';
import {
  READ_TIMEOUT_SECONDS, SECONDS_PER_READ, STEP_DESIGN, estimateReadTime, formatElapsed, readLockBlockReason, startReadJob, type ReadJob
} from '../services/scriptReadPolicy';
import { SCAN_MAX_READS, SHOW_HEURISTIC_TEXT, describeScan, scanScriptsForLights, showScriptIds } from '../services/showLightScanner';
import {
  clearScanCache, describeCache, loadScanCache, mergeScan, pruneCache, saveScanCache, usageFromCache, type ShowLightScanCache
} from '../services/showLightScanCache';

const props = defineProps<{
  knownEntityIds: readonly string[];
  /** entity ids already on the canvas: they are never ticked, so they are not counted */
  addedEntityIds: readonly string[];
}>();
const emit = defineEmits<{ (e: 'apply', usage: Map<string, number>): void }>();

const FOLLOW_TEXT = 'If the coordinator starts other scripts whose names do not match the show, those are read too.';

const shows = ref<GroupedShow[]>([]);
const liveScriptIds = ref<ReadonlySet<string>>(new Set());
const selectedKey = ref('');
const listLoading = ref(false);
const listError = ref('');

const running = ref(false);
const cancelling = ref(false);
const scanAllPending = ref(false);
const progress = ref({ done: 0, total: 0 });
const startedAt = ref(0);
const nowMs = ref(Date.now());
const message = ref('');
const failed = ref(false);
const warned = ref(false);
const cache = ref<ShowLightScanCache | null>(loadScanCache());

const { locked, cooldownText, busyLabel } = useReadLockStatus();

let job: ReadJob | null = null;
let tick: ReturnType<typeof setInterval> | undefined;

const selectedShow = computed(() => shows.value.find(show => show.key === selectedKey.value));
const cacheInfo = computed(() => (cache.value ? describeCache(cache.value) : null));
const scanDisabled = computed(() => running.value || locked.value);
/** Why scanning is closed right now when it was not this panel's own job. */
const lockNote = computed(() => cooldownText.value || (busyLabel.value ? `Home Assistant is still being read for ${busyLabel.value}. Wait for that to finish first.` : ''));
const knownSet = () => new Set(props.knownEntityIds.map(id => id.toLowerCase()));
const readsFor = (show: GroupedShow): number => showScriptIds(show).length;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

const lastTriggered = (show: GroupedShow): number => {
  const scripts = [show.coordinator, show.singleScript, ...show.partScripts];
  return Math.max(0, ...scripts.map(s => Date.parse(String(s?.attributes?.last_triggered ?? '')) || 0));
};

const connect = (): boolean => {
  const config = homeAssistantService.loadConfigFromStorage();
  if (!config?.url || !config?.token) {
    failed.value = true;
    message.value = 'Home Assistant is not connected yet. Use Connect to Home Assistant on the first step, then try again.';
    return false;
  }
  homeAssistantService.initialize(config);
  return true;
};

/**
 * Takes a fresh script list (one GET of /states): groups the shows, remembers which script ids exist, and drops saved
 * results for scripts that no longer exist. An empty list is ignored for pruning (Home Assistant may be restarting).
 */
const adoptScriptList = (scripts: HomeAssistantScript[]) => {
  liveScriptIds.value = new Set(scripts.map(script => script.entity_id));
  shows.value = groupShowScripts(scripts);
  const stored = loadScanCache();
  if (stored && scripts.length > 0) {
    const pruned = pruneCache(stored, liveScriptIds.value);
    if (pruned !== stored) {
      if (pruned) saveScanCache(pruned);
      else clearScanCache();
    }
    cache.value = pruned;
  } else {
    cache.value = stored;
  }
};

/** One GET of /states: the shows are grouped from script names, with no script config read. */
const loadShows = async () => {
  if (!connect()) return;
  listLoading.value = true;
  listError.value = '';
  try {
    adoptScriptList(await homeAssistantService.getScripts());
    // Default to the show that ran most recently, so the scoped scan is the one the user is working on.
    const newest = [...shows.value].sort((a, b) => lastTriggered(b) - lastTriggered(a))[0];
    selectedKey.value = newest?.key ?? '';
  } catch (error: any) {
    listError.value = error?.message || 'Could not read the show list from Home Assistant.';
  } finally {
    listLoading.value = false;
  }
};

/** Ticks the cached lights. Returns how many are ticked (not counting ones already on the canvas) and how many were skipped for that reason. */
const applyCache = (current: ShowLightScanCache): { ticked: number; alreadyAdded: number } => {
  const usage = usageFromCache(current, knownSet());
  emit('apply', usage);
  const added = new Set(props.addedEntityIds.map(id => id.toLowerCase()));
  const alreadyAdded = [...usage.keys()].filter(id => added.has(id.toLowerCase())).length;
  return { ticked: usage.size - alreadyAdded, alreadyAdded };
};

const tickedText = ({ ticked, alreadyAdded }: { ticked: number; alreadyAdded: number }) =>
  `${plural(ticked, 'light')} ticked${alreadyAdded > 0 ? `, ${alreadyAdded} more already on your canvas` : ''}`;

const runScan = async (scriptIds: string[], scope: string) => {
  if (running.value || !connect()) return;
  const blocked = readLockBlockReason();
  if (blocked) {
    failed.value = true;
    warned.value = false;
    message.value = blocked;
    return;
  }
  job = startReadJob('the light scan', STEP_DESIGN);
  job.signal.addEventListener('abort', () => { cancelling.value = true; });
  running.value = true;
  cancelling.value = false;
  failed.value = false;
  warned.value = false;
  message.value = '';
  progress.value = { done: 0, total: Math.min(scriptIds.length, SCAN_MAX_READS) };
  startedAt.value = Date.now();
  nowMs.value = startedAt.value;
  tick = setInterval(() => { nowMs.value = Date.now(); }, 1000);
  try {
    const result = await scanScriptsForLights(scriptIds, knownSet(), p => { progress.value = { done: p.done, total: p.total }; }, job, liveScriptIds.value);
    const summary = describeScan(result);
    const readCount = result.scriptsRead;

    if (readCount === 0) {
      // Nothing was read: keep the saved scan and the user's ticks exactly as they are.
      failed.value = !result.cancelled;
      message.value = `${summary} Nothing was read, so your ticks and the saved scan are unchanged.`;
      return;
    }

    const partial = (result.cancelled && result.scriptsNotRead > 0) || !!result.stopReason;
    // Re-read the saved scan right before merging: another tab may have saved since this panel loaded.
    const merged = mergeScan(loadScanCache(), result.scripts, partial ? `${scope} (partial)` : scope);
    if (!saveScanCache(merged)) message.value = 'Could not save the result in this browser (storage is full or blocked). ';
    cache.value = merged;

    if (result.cancelled) {
      message.value += result.scriptsNotRead > 0
        ? `${summary} No more reads were sent; the read in progress was left to finish on Home Assistant. What was read is saved; use "Use last result" to tick it.`
        : `${summary} Cancelled after the last read, so nothing was ticked. What was read is saved; use "Use last result" to tick it.`;
      return;
    }
    const counts = applyCache(merged);
    const noLights = result.usage.size === 0;
    failed.value = noLights && result.scriptsCounted === 0 && result.scriptsUnreadable > 0;
    warned.value = !!result.stopReason;
    message.value += noLights
      ? `${summary} Nothing new to select from ${scope}.${counts.ticked > 0 ? ` ${plural(counts.ticked, 'light')} from earlier scans stay ticked.` : ''}`
      : `${summary} ${tickedText(counts)} (this and earlier scans); untick anything you do not want.`;
  } catch (error: any) {
    failed.value = true;
    message.value = error?.message || 'Could not scan the Home Assistant scripts.';
  } finally {
    if (tick) clearInterval(tick);
    tick = undefined;
    job?.release();
    job = null;
    running.value = false;
    cancelling.value = false;
  }
};

const scanSelected = () => {
  const show = selectedShow.value;
  if (show) void runScan(showScriptIds(show), `show “${show.title}”`);
};

const scanAll = async () => {
  if (running.value || scanAllPending.value || !connect()) return;
  const blocked = readLockBlockReason();
  if (blocked) {
    failed.value = true;
    warned.value = false;
    message.value = blocked;
    return;
  }
  let ids: string[];
  scanAllPending.value = true;
  try {
    const scripts = await homeAssistantService.getScripts();
    adoptScriptList(scripts);
    ids = scripts.map(script => script.entity_id);
  } catch (error: any) {
    failed.value = true;
    message.value = error?.message || 'Could not read the script list from Home Assistant.';
    return;
  } finally {
    scanAllPending.value = false;
  }
  const reads = Math.min(ids.length, SCAN_MAX_READS);
  const ok = confirm(
    `Scan all ${reads} scripts?\n\nThis takes ${estimateReadTime(reads)} and loads Home Assistant: it re-reads its whole scripts.yaml for every script, one after another (that file can be multi-MB on busy installs).\n\nDo not run it during a show (${describeShowWindow(installation)}). You can cancel, but a read already in progress still finishes on Home Assistant.`
  );
  if (ok) void runScan(ids, `all ${reads} scripts`);
};

const cancelScan = () => {
  if (!job || job.signal.aborted) return;
  cancelling.value = true;
  job.cancel('user');
};

const useLastResult = () => {
  if (!cache.value || running.value) return;
  failed.value = false;
  warned.value = false;
  const counts = applyCache(cache.value);
  const info = describeCache(cache.value);
  message.value = counts.ticked + counts.alreadyAdded > 0
    ? `Used the last result (${info.when}, ${info.scope}): ${tickedText(counts)}. No scripts were read.`
    : 'The last result has no lights that Home Assistant still lists. Scan a show instead.';
};

const clearSaved = () => {
  if (running.value) return;
  clearScanCache();
  cache.value = null;
  failed.value = false;
  warned.value = false;
  message.value = 'Cleared the saved scan. Your current ticks are unchanged.';
};

onMounted(() => void loadShows());
onUnmounted(() => {
  job?.cancel('unmounted');
  if (tick) clearInterval(tick);
});
</script>

<style scoped>
.scan-panel {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 8px 0;
  padding: 8px;
  border: 1px solid rgba(245, 158, 11, 0.25);
  border-radius: 6px;
  background: rgba(245, 158, 11, 0.05);
}

.scan-title {
  font-size: 13px;
}

.scan-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.scan-row select {
  flex: 1 1 160px;
  min-width: 0;
}

.scan-help {
  margin: 0;
  font-size: 12px;
  color: #a0a0a0;
  line-height: 1.4;
}

.scan-error {
  color: #ff8a80;
}

.scan-warn {
  color: #fde68a;
}

.scan-progress {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: #fde68a;
}
</style>
