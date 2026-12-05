<template>
  <div class="panel-page">
    <header class="panel-header">
      <h2>Schedule</h2>
      <p>Playlist of library show ids. HACLS publishes play payloads on the configured MQTT topic inside the show window.</p>
    </header>

    <p v-if="!SESSION_MODE" class="hint">Schedule control requires the HACLS panel session.</p>
    <p v-if="statusMsg" class="status" :class="statusMsg.kind" role="status">{{ statusMsg.message }}</p>

    <section v-if="showLegacyBanner" class="legacy-banner" aria-labelledby="legacy-banner-title">
      <h3 id="legacy-banner-title">Existing setup detected</h3>
      <p class="legacy-lead">
        Home Assistant already has a Christmas light playlist. Import it into HACLS library and schedule without
        rewriting your HA automations.
      </p>

      <div v-if="legacyDetect?.songs?.length" class="legacy-block">
        <strong>Songs</strong>
        <ol class="legacy-songs">
          <li v-for="song in orderedLegacySongs" :key="song.proposedShowId">
            {{ song.name }}
            <span v-if="song.alreadyInLibrary" class="legacy-tag">already in library</span>
          </li>
        </ol>
      </div>

      <div v-if="legacyPlaylistIndexLine" class="legacy-block">
        <strong>Playlist index</strong>
        <p class="legacy-detail">{{ legacyPlaylistIndexLine }}</p>
      </div>

      <div v-if="legacyWindowLine" class="legacy-block">
        <strong>Proposed show window</strong>
        <p class="legacy-detail">{{ legacyWindowLine }}</p>
      </div>

      <p v-if="legacyDetect?.dualFireRisk" class="legacy-warn" role="status">
        Dual-fire risk: the Home Assistant playlist loop is still enabled. Import will leave the HACLS schedule
        disabled until you turn that loop off in HA.
      </p>

      <ul v-if="legacyDetect?.warnings?.length" class="legacy-warnings">
        <li v-for="(w, i) in legacyDetect.warnings" :key="i">{{ w }}</li>
      </ul>

      <p v-if="legacyStatus" class="status" :class="legacyStatus.kind" role="status">{{ legacyStatus.message }}</p>

      <div class="legacy-actions">
        <button :disabled="!canLegacyImport" @click="runLegacyImport">
          {{ legacyImporting ? 'Importing…' : 'Import into HACLS' }}
        </button>
        <button class="secondary small" :disabled="legacyDetecting || legacyImporting" @click="runLegacyDetect">
          {{ legacyDetecting ? 'Scanning…' : 'Re-scan' }}
        </button>
      </div>
    </section>

    <div class="status-card" v-if="SESSION_MODE">
      <div><strong>Status:</strong> {{ schedule.status || (schedule.enabled ? 'waiting' : 'idle') }}</div>
      <p class="hint" :class="{ 'dual-fire-strong': dualFireRisk }">
        <template v-if="dualFireRisk">
          Dual-fire risk is active: disable your Home Assistant playlist-loop automation before enabling this
          switch, or MQTT play payloads may publish twice.
        </template>
        <template v-else>
          If you still use a Home Assistant playlist-loop automation, turn it off before enabling this switch so MQTT
          play payloads are not published twice.
        </template>
      </p>
      <div v-if="schedule.current_show_id"><strong>Current:</strong> {{ schedule.current_show_id }}</div>
      <div v-if="schedule.next_show_id"><strong>Next:</strong> {{ schedule.next_show_id }}</div>
      <div v-if="schedule.ends_at"><strong>Ends at:</strong> {{ schedule.ends_at }}</div>
      <div v-if="typeof schedule.window_active === 'boolean'">
        <strong>Window:</strong> {{ schedule.window_active ? 'active' : 'outside' }}
      </div>
    </div>

    <label class="checkbox">
      <input v-model="schedule.enabled" type="checkbox" :disabled="!SESSION_MODE" />
      Enable schedule loop
    </label>

    <section class="playlist">
      <div class="toolbar">
        <h3>Playlist</h3>
        <button class="secondary small" :disabled="!SESSION_MODE || loading" @click="refresh">↻ Refresh</button>
      </div>

      <p v-if="libraryIds.length === 0" class="muted">No library shows yet. Save a show in the Library tab first.</p>

      <ul class="playlist-list">
        <li v-for="(id, index) in schedule.playlist" :key="`${id}-${index}`" class="playlist-row">
          <span class="idx">{{ index + 1 }}.</span>
          <select v-model="schedule.playlist[index]" :disabled="!SESSION_MODE">
            <option v-for="opt in libraryIds" :key="opt" :value="opt">{{ opt }}</option>
            <option v-if="!libraryIds.includes(id)" :value="id">{{ id }} (missing)</option>
          </select>
          <button class="small secondary" :disabled="index === 0" @click="move(index, -1)">↑</button>
          <button class="small secondary" :disabled="index >= schedule.playlist.length - 1" @click="move(index, 1)">↓</button>
          <button class="small danger" @click="removeAt(index)">Remove</button>
        </li>
      </ul>

      <div class="add-row">
        <select v-model="addId" :disabled="!SESSION_MODE || libraryIds.length === 0">
          <option value="">Add show…</option>
          <option v-for="opt in libraryIds" :key="opt" :value="opt">{{ opt }}</option>
        </select>
        <button class="secondary" :disabled="!addId" @click="addShow">Add</button>
      </div>
    </section>

    <div class="actions">
      <button :disabled="!SESSION_MODE || saving" @click="save">{{ saving ? 'Saving…' : 'Save schedule' }}</button>
      <button class="secondary" :disabled="!SESSION_MODE || acting" @click="startLoop">Start now</button>
      <button class="danger" :disabled="!SESSION_MODE || acting" @click="stopLoop">Stop</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import {
  SESSION_MODE,
  fetchSessionLegacyDetect,
  fetchSessionLibrary,
  fetchSessionSchedule,
  postSessionLegacyImport,
  postSessionScheduleStart,
  postSessionScheduleStop,
  putSessionSchedule,
  type LegacyDetectResponse,
  type SessionSchedule,
} from '../services/haSessionApi';

const loading = ref(false);
const saving = ref(false);
const acting = ref(false);
const addId = ref('');
const libraryIds = ref<string[]>([]);
const statusMsg = ref<{ kind: 'success' | 'error' | 'info'; message: string } | null>(null);

const legacyDetect = ref<LegacyDetectResponse | null>(null);
const legacyDetecting = ref(false);
const legacyImporting = ref(false);
const legacyStatus = ref<{ kind: 'success' | 'error' | 'info'; message: string } | null>(null);

const schedule = reactive<SessionSchedule>({
  version: 1,
  enabled: false,
  playlist: [],
  forceOutsideWindow: false,
});

const dualFireRisk = computed(() => legacyDetect.value?.dualFireRisk === true);

const showLegacyBanner = computed(() => {
  const d = legacyDetect.value;
  if (!SESSION_MODE || !d?.detected) return false;
  // Contract §7: only while HACLS library or schedule playlist is still empty.
  const libraryEmpty = (d.hacls?.libraryShowCount ?? 0) === 0;
  const playlistEmpty = (d.hacls?.schedulePlaylistCount ?? 0) === 0;
  return libraryEmpty || playlistEmpty;
});

const canLegacyImport = computed(
  () => (legacyDetect.value?.songs?.length ?? 0) > 0 && !legacyImporting.value && !legacyDetecting.value,
);

const orderedLegacySongs = computed(() => {
  const d = legacyDetect.value;
  if (!d) return [];
  const byId = new Map(d.songs.map((s) => [s.proposedShowId, s]));
  const ordered: typeof d.songs = [];
  for (const id of d.proposedPlaylist) {
    const song = byId.get(id);
    if (song) {
      ordered.push(song);
      byId.delete(id);
    }
  }
  for (const song of byId.values()) ordered.push(song);
  return ordered;
});

const legacyPlaylistIndexLine = computed(() => {
  const idx = legacyDetect.value?.playlistIndex;
  if (!idx?.found || !idx.entityId) return '';
  const name = idx.friendlyName || idx.entityId;
  const value = typeof idx.value === 'number' ? String(idx.value) : '—';
  return `${name} (${idx.entityId}) · value ${value}`;
});

const legacyWindowLine = computed(() => {
  const proposed = legacyDetect.value?.showWindow?.proposedShowWindow;
  if (!proposed) return '';
  const start = proposed.start;
  let startText = '—';
  if (start?.mode === 'sunset') {
    const offset = typeof start.offsetMinutes === 'number' ? start.offsetMinutes : 0;
    startText = offset === 0 ? 'sunset' : `sunset ${offset > 0 ? '+' : ''}${offset} min`;
  } else if (start?.time) {
    startText = start.time;
  } else if (start?.mode) {
    startText = start.mode;
  }
  const end = proposed.end || '—';
  const guard =
    typeof proposed.guardLeadMinutes === 'number' ? ` · guard ${proposed.guardLeadMinutes} min` : '';
  return `${startText} → ${end}${guard}`;
});

const apply = (data: SessionSchedule) => {
  schedule.version = data.version;
  schedule.enabled = data.enabled;
  schedule.playlist = [...data.playlist];
  schedule.forceOutsideWindow = data.forceOutsideWindow;
  schedule.status = data.status;
  schedule.window_active = data.window_active;
  schedule.current_show_id = data.current_show_id;
  schedule.next_show_id = data.next_show_id;
  schedule.playlist_index = data.playlist_index;
  schedule.ends_at = data.ends_at;
};

const runLegacyDetect = async () => {
  if (!SESSION_MODE) return;
  legacyDetecting.value = true;
  legacyStatus.value = null;
  try {
    legacyDetect.value = await fetchSessionLegacyDetect();
  } catch (err) {
    legacyStatus.value = {
      kind: 'error',
      message: err instanceof Error ? err.message : 'Could not scan for a legacy setup.',
    };
  } finally {
    legacyDetecting.value = false;
  }
};

const runLegacyImport = async () => {
  if (!SESSION_MODE) return;
  legacyImporting.value = true;
  legacyStatus.value = null;
  statusMsg.value = null;
  try {
    const result = await postSessionLegacyImport();
    const count = result.importedShowIds.length;
    const warnTail =
      result.warnings?.length ? ` ${result.warnings[0]}` : result.dualFireRisk
        ? ' Disable the HA playlist loop before enabling the schedule.'
        : '';
    legacyStatus.value = {
      kind: 'success',
      message: `Imported ${count} show${count === 1 ? '' : 's'} into HACLS.${warnTail}`,
    };
    statusMsg.value = {
      kind: 'success',
      message: result.dualFireRisk
        ? `Legacy import complete (${count} show${count === 1 ? '' : 's'}). Schedule left disabled while the HA loop is on.`
        : `Legacy import complete (${count} show${count === 1 ? '' : 's'}).`,
    };
    await refresh();
    await runLegacyDetect();
  } catch (err) {
    legacyStatus.value = {
      kind: 'error',
      message: err instanceof Error ? err.message : 'Could not import the legacy setup.',
    };
  } finally {
    legacyImporting.value = false;
  }
};

const refresh = async () => {
  if (!SESSION_MODE) return;
  loading.value = true;
  try {
    const [sched, library] = await Promise.all([fetchSessionSchedule(), fetchSessionLibrary()]);
    apply(sched);
    libraryIds.value = library.shows.map((s) => s.id);
  } catch (err) {
    statusMsg.value = {
      kind: 'error',
      message: err instanceof Error ? err.message : 'Could not load schedule.',
    };
  } finally {
    loading.value = false;
  }
};

const move = (index: number, delta: number) => {
  const target = index + delta;
  if (target < 0 || target >= schedule.playlist.length) return;
  const copy = [...schedule.playlist];
  const [item] = copy.splice(index, 1);
  copy.splice(target, 0, item);
  schedule.playlist = copy;
};

const removeAt = (index: number) => {
  schedule.playlist = schedule.playlist.filter((_, i) => i !== index);
};

const addShow = () => {
  if (!addId.value) return;
  schedule.playlist = [...schedule.playlist, addId.value];
  addId.value = '';
};

const save = async () => {
  saving.value = true;
  statusMsg.value = null;
  try {
    const saved = await putSessionSchedule({
      version: schedule.version || 1,
      enabled: schedule.enabled,
      playlist: [...schedule.playlist],
      forceOutsideWindow: schedule.forceOutsideWindow,
    });
    apply({ ...schedule, ...saved });
    statusMsg.value = { kind: 'success', message: 'Schedule saved.' };
  } catch (err) {
    statusMsg.value = {
      kind: 'error',
      message: err instanceof Error ? err.message : 'Could not save schedule.',
    };
  } finally {
    saving.value = false;
  }
};

const startLoop = async () => {
  acting.value = true;
  try {
    await postSessionScheduleStart(false);
    statusMsg.value = { kind: 'success', message: 'Start requested.' };
    await refresh();
  } catch (err) {
    statusMsg.value = {
      kind: 'error',
      message: err instanceof Error ? err.message : 'Could not start.',
    };
  } finally {
    acting.value = false;
  }
};

const stopLoop = async () => {
  acting.value = true;
  try {
    await postSessionScheduleStop();
    statusMsg.value = { kind: 'success', message: 'Stop requested.' };
    await refresh();
  } catch (err) {
    statusMsg.value = {
      kind: 'error',
      message: err instanceof Error ? err.message : 'Could not stop.',
    };
  } finally {
    acting.value = false;
  }
};

onMounted(() => {
  void refresh();
  if (SESSION_MODE) void runLegacyDetect();
});
</script>

<style scoped>
.panel-page {
  max-width: 800px;
  margin: 0 auto;
  padding: 24px 16px 40px;
}
.panel-header h2 {
  margin-bottom: 6px;
}
.panel-header p,
.hint,
.muted {
  color: #a0a0a0;
  font-size: 14px;
}
.status {
  margin: 10px 0;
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
.legacy-banner {
  margin: 16px 0;
  padding: 14px 16px;
  background: rgba(120, 160, 220, 0.08);
  border: 1px solid rgba(140, 180, 240, 0.28);
  border-radius: 8px;
}
.legacy-banner h3 {
  margin: 0 0 6px;
  font-size: 16px;
}
.legacy-lead {
  margin: 0 0 12px;
  color: #b8c4d8;
  font-size: 13px;
}
.legacy-block {
  margin: 10px 0;
  font-size: 13px;
}
.legacy-block strong {
  display: block;
  margin-bottom: 4px;
}
.legacy-songs {
  margin: 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.legacy-tag {
  margin-left: 6px;
  color: #8a9bb0;
  font-size: 12px;
}
.legacy-detail {
  margin: 0;
  color: #c8d0e0;
}
.legacy-warn {
  margin: 10px 0 0;
  color: #ffcc8a;
  font-size: 13px;
}
.legacy-warnings {
  margin: 8px 0 0;
  padding-left: 18px;
  color: #c8b88a;
  font-size: 12px;
}
.legacy-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 14px;
}
.status-card {
  margin: 16px 0;
  padding: 12px 14px;
  background: rgba(255, 255, 255, 0.04);
  border: 1px solid rgba(255, 255, 255, 0.08);
  border-radius: 8px;
  font-size: 13px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.hint.dual-fire-strong {
  color: #ffcc8a;
}
.checkbox {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 12px 0 18px;
  font-size: 14px;
}
.toolbar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 10px;
}
.playlist-list {
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.playlist-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.playlist-row select {
  flex: 1 1 180px;
  min-width: 140px;
}
.idx {
  width: 24px;
  color: #8a8a8a;
}
.add-row {
  display: flex;
  gap: 8px;
  margin-top: 12px;
}
.add-row select {
  flex: 1;
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 24px;
}
button.small {
  padding: 6px 10px;
  font-size: 13px;
}
</style>
