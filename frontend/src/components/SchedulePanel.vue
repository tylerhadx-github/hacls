<template>
  <div class="panel-page">
    <header class="panel-header">
      <h2>Schedule</h2>
      <p>Playlist of library show ids. HACLS publishes play payloads on the configured MQTT topic inside the show window.</p>
    </header>

    <p v-if="!SESSION_MODE" class="hint">Schedule control requires the HACLS panel session.</p>
    <p v-if="statusMsg" class="status" :class="statusMsg.kind" role="status">{{ statusMsg.message }}</p>

    <div class="status-card" v-if="SESSION_MODE">
      <div><strong>Status:</strong> {{ schedule.status || (schedule.enabled ? 'waiting' : 'idle') }}</div>
      <p class="hint">
        If you still use a Home Assistant playlist-loop automation, turn it off before enabling this switch so MQTT play
        payloads are not published twice.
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
import { onMounted, reactive, ref } from 'vue';
import {
  SESSION_MODE,
  fetchSessionLibrary,
  fetchSessionSchedule,
  postSessionScheduleStart,
  postSessionScheduleStop,
  putSessionSchedule,
  type SessionSchedule,
} from '../services/haSessionApi';

const loading = ref(false);
const saving = ref(false);
const acting = ref(false);
const addId = ref('');
const libraryIds = ref<string[]>([]);
const statusMsg = ref<{ kind: 'success' | 'error' | 'info'; message: string } | null>(null);

const schedule = reactive<SessionSchedule>({
  version: 1,
  enabled: false,
  playlist: [],
  forceOutsideWindow: false,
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
