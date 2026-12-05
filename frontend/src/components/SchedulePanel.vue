<template>
  <div class="panel-page">
    <header class="panel-header">
      <h2>Schedule</h2>
      <p>
        Playlist of library show ids. Choose whether HACLS’s interim MQTT publisher or a visible Home Assistant
        automation owns the nightly loop.
      </p>
    </header>

    <p v-if="!SESSION_MODE" class="hint">Schedule control requires the HACLS panel session.</p>
    <p v-if="statusMsg" class="status" :class="statusMsg.kind" role="status">{{ statusMsg.message }}</p>

    <p
      v-if="SESSION_MODE && legacyDetecting && !showLegacyBanner"
      class="status info"
      role="status"
    >
      Scanning Home Assistant for an existing playlist setup… (first scan can take a bit)
    </p>
    <p
      v-else-if="SESSION_MODE && legacyStatus && !showLegacyBanner"
      class="status"
      :class="legacyStatus.kind"
      role="status"
    >
      {{ legacyStatus.message }}
    </p>
    <div v-else-if="SESSION_MODE && legacyDetect && !legacyDetect.detected && !legacyDetecting" class="legacy-miss">
      <p class="muted">No existing Christmas playlist setup detected.</p>
      <button class="secondary small" :disabled="legacyDetecting" @click="runLegacyDetect">Re-scan</button>
    </div>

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

    <section v-if="SESSION_MODE" class="mode-section" aria-labelledby="loop-mode-title">
      <h3 id="loop-mode-title">Loop ownership</h3>
      <fieldset class="mode-fieldset" :disabled="!SESSION_MODE || modeSaving">
        <legend class="sr-only">Loop mode</legend>
        <label class="mode-option">
          <input
            v-model="selectedLoopMode"
            type="radio"
            value="mqtt_publisher"
            :disabled="modeSaving"
            @change="onLoopModeChange"
          />
          <span>
            <strong>HACLS MQTT publisher (interim)</strong>
            <span class="mode-desc">Current 0.6 behavior: HACLS publishes play payloads inside the show window.</span>
          </span>
        </label>
        <label class="mode-option">
          <input
            v-model="selectedLoopMode"
            type="radio"
            value="ha_automation"
            :disabled="modeSaving"
            @change="onLoopModeChange"
          />
          <span>
            <strong>Home Assistant automation (recommended)</strong>
            <span class="mode-desc">
              Visible automation in Settings → Automations. Preview &amp; apply writes it; the MQTT publisher stays idle.
            </span>
          </span>
        </label>
      </fieldset>
    </section>

    <div class="status-card" v-if="SESSION_MODE">
      <div><strong>Status:</strong> {{ schedule.status || (schedule.enabled ? 'waiting' : 'idle') }}</div>
      <p v-if="isHaMode" class="hint ha-safe" role="status">
        Dual-fire is not possible in HA automation mode: the MQTT publisher does not run. Enable toggles the HA
        automation only.
      </p>
      <p v-else class="hint" :class="{ 'dual-fire-strong': dualFireRisk }">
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
      <div v-if="isHaMode && haLoopSummary" class="ha-loop-meta">
        <div class="ha-loop-row">
          <strong>HA loop:</strong>
          <span>{{ haLoopSummary }}</span>
          <span v-if="schedule.haLoop?.drift" class="drift-badge" title="Live automation differs from last HACLS write">
            Drift
          </span>
          <span
            v-else-if="schedule.haLoop?.writable === false"
            class="blocked-badge"
            title="Automation has no writable config id"
          >
            Not writable
          </span>
        </div>
      </div>
    </div>

    <label class="checkbox">
      <input v-model="schedule.enabled" type="checkbox" :disabled="!SESSION_MODE" />
      <span v-if="isHaMode">Enable HA playlist-loop automation (does not auto-start until you check this)</span>
      <span v-else>Enable schedule loop</span>
    </label>
    <p v-if="isHaMode" class="hint enable-hint">
      This checkbox turns the managed Home Assistant automation on or off. Switching into HA mode never enables it
      for you.
    </p>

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

    <section v-if="SESSION_MODE && isHaMode" class="ha-apply-section" aria-labelledby="ha-apply-title">
      <div class="toolbar">
        <h3 id="ha-apply-title">Home Assistant loop</h3>
        <button class="secondary small" :disabled="previewing || applying" @click="runPreview">
          {{ previewing ? 'Previewing…' : 'Preview' }}
        </button>
      </div>
      <p class="hint">
        Playlist edits are not written to the HA automation until you preview and confirm apply. Legacy import never
        rewrites HA.
      </p>

      <div v-if="haPreview" class="preview-card">
        <div class="preview-head">
          <strong>
            {{
              haPreview.action === 'adopt'
                ? 'Adopt existing automation'
                : haPreview.action === 'create'
                  ? 'Create new automation'
                  : 'Cannot manage yet'
            }}
          </strong>
          <span v-if="haPreview.drift" class="drift-badge">Drift</span>
        </div>
        <p v-if="haPreview.message" class="preview-msg">{{ haPreview.message }}</p>
        <ul class="preview-meta">
          <li v-if="haPreview.alias"><strong>Alias:</strong> {{ haPreview.alias }}</li>
          <li v-if="haPreview.entityId"><strong>Entity:</strong> {{ haPreview.entityId }}</li>
          <li v-if="haPreview.configId"><strong>Config id:</strong> {{ haPreview.configId }}</li>
          <li><strong>Expect SHA:</strong> {{ haPreview.expectSha256 }}</li>
          <li><strong>Backup before write:</strong> {{ haPreview.backupNeeded ? 'yes' : 'no' }}</li>
          <li><strong>Writable:</strong> {{ haPreview.writable ? 'yes' : 'no' }}</li>
        </ul>
        <ul v-if="haPreview.vocabularyNotes.length" class="legacy-warnings">
          <li v-for="(note, i) in haPreview.vocabularyNotes" :key="`vn-${i}`">{{ note }}</li>
        </ul>
        <ul v-if="haPreview.warnings.length" class="legacy-warnings">
          <li v-for="(w, i) in haPreview.warnings" :key="`pw-${i}`">{{ w }}</li>
        </ul>
        <div v-if="haPreview.durationsUsed.length" class="legacy-block">
          <strong>Durations</strong>
          <ul class="duration-list">
            <li v-for="d in haPreview.durationsUsed" :key="d.showId">
              {{ d.showId }}: {{ d.durationSeconds }}s
              <span v-if="d.source" class="legacy-tag">{{ d.source }}</span>
            </li>
          </ul>
        </div>
        <label v-if="haPreview.drift || schedule.haLoop?.drift" class="checkbox force-overwrite">
          <input v-model="forceHandEditOverwrite" type="checkbox" />
          Overwrite hand-edits in Home Assistant (I understand HA UI changes will be lost)
        </label>
        <div class="legacy-actions">
          <button
            :disabled="!canApplyHaLoop"
            @click="runApply"
          >
            {{ applying ? 'Applying…' : 'Preview & apply to HA' }}
          </button>
        </div>
      </div>
      <p v-else class="muted">Run Preview to see adopt vs create, drift, and the generated automation before writing.</p>

      <div v-if="backups.length" class="backup-block">
        <strong>Backups</strong>
        <ul class="backup-list">
          <li v-for="b in backups" :key="b.backupId" class="backup-row">
            <span>{{ b.savedAt || b.backupId }}{{ b.alias ? ` · ${b.alias}` : '' }}</span>
            <button
              class="small secondary"
              :disabled="restoringId === b.backupId"
              @click="runRestore(b)"
            >
              {{ restoringId === b.backupId ? 'Restoring…' : 'Restore' }}
            </button>
          </li>
        </ul>
      </div>
    </section>

    <div class="actions">
      <button :disabled="!SESSION_MODE || saving" @click="save">
        {{ saving ? 'Saving…' : isHaMode ? 'Save playlist' : 'Save schedule' }}
      </button>
      <button
        v-if="isHaMode && !haPreview"
        class="secondary"
        :disabled="!SESSION_MODE || previewing || applying"
        @click="runPreview"
      >
        {{ previewing ? 'Previewing…' : 'Preview & apply to HA' }}
      </button>
      <button class="secondary" :disabled="!SESSION_MODE || acting" @click="startLoop">
        {{ isHaMode ? 'Enable / start HA loop' : 'Start now' }}
      </button>
      <button class="danger" :disabled="!SESSION_MODE || acting" @click="stopLoop">
        {{ isHaMode ? 'Disable HA loop' : 'Stop' }}
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';
import {
  SESSION_MODE,
  fetchSessionHaLoopBackups,
  fetchSessionHaLoopPreview,
  fetchSessionLegacyDetect,
  fetchSessionLibrary,
  fetchSessionSchedule,
  postSessionHaLoopApply,
  postSessionHaLoopRestore,
  postSessionLegacyImport,
  postSessionScheduleStart,
  postSessionScheduleStop,
  putSessionSchedule,
  type LegacyDetectResponse,
  type ScheduleLoopMode,
  type SessionHaLoopBackupMeta,
  type SessionHaLoopPreview,
  type SessionSchedule,
} from '../services/haSessionApi';

const loading = ref(false);
const saving = ref(false);
const acting = ref(false);
const modeSaving = ref(false);
const previewing = ref(false);
const applying = ref(false);
const restoringId = ref<string | null>(null);
const addId = ref('');
const libraryIds = ref<string[]>([]);
const statusMsg = ref<{ kind: 'success' | 'error' | 'info'; message: string } | null>(null);

const legacyDetect = ref<LegacyDetectResponse | null>(null);
const legacyDetecting = ref(false);
const legacyImporting = ref(false);
const legacyStatus = ref<{ kind: 'success' | 'error' | 'info'; message: string } | null>(null);

const selectedLoopMode = ref<ScheduleLoopMode>('mqtt_publisher');
const haPreview = ref<SessionHaLoopPreview | null>(null);
const forceHandEditOverwrite = ref(false);
const backups = ref<SessionHaLoopBackupMeta[]>([]);

const schedule = reactive<SessionSchedule>({
  version: 1,
  enabled: false,
  playlist: [],
  forceOutsideWindow: false,
  loopMode: 'mqtt_publisher',
  haLoop: null,
});

const isHaMode = computed(() => schedule.loopMode === 'ha_automation');
const dualFireRisk = computed(() => legacyDetect.value?.dualFireRisk === true);

const haLoopSummary = computed(() => {
  const loop = schedule.haLoop;
  if (!loop) return '';
  const alias = loop.alias || 'Playlist loop';
  const entity = loop.entityId || loop.configId;
  if (!entity) return alias;
  return `${alias} (${entity})`;
});

const canApplyHaLoop = computed(() => {
  if (!haPreview.value || applying.value || previewing.value) return false;
  if (haPreview.value.action === 'blocked' || !haPreview.value.writable) return false;
  if ((haPreview.value.drift || schedule.haLoop?.drift) && !forceHandEditOverwrite.value) return false;
  return true;
});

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
  schedule.loopMode = data.loopMode || 'mqtt_publisher';
  schedule.haLoop = data.haLoop ?? null;
  schedule.status = data.status;
  schedule.window_active = data.window_active;
  schedule.current_show_id = data.current_show_id;
  schedule.next_show_id = data.next_show_id;
  schedule.playlist_index = data.playlist_index;
  schedule.ends_at = data.ends_at;
  selectedLoopMode.value = schedule.loopMode;
};

/** Snapshot for PUT /schedule (playlist copied so the editor can keep mutating). */
const scheduleForPut = (overrides: Partial<SessionSchedule> = {}): SessionSchedule => ({
  version: schedule.version || 1,
  enabled: schedule.enabled,
  playlist: [...schedule.playlist],
  forceOutsideWindow: schedule.forceOutsideWindow,
  loopMode: schedule.loopMode,
  haLoop: schedule.haLoop,
  ...overrides,
});

watch(
  () => schedule.loopMode,
  (mode) => {
    if (mode !== 'ha_automation') {
      haPreview.value = null;
      forceHandEditOverwrite.value = false;
    }
  },
);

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

const loadBackups = async () => {
  if (!SESSION_MODE || schedule.loopMode !== 'ha_automation') {
    backups.value = [];
    return;
  }
  try {
    backups.value = await fetchSessionHaLoopBackups();
  } catch {
    backups.value = [];
  }
};

const refresh = async () => {
  if (!SESSION_MODE) return;
  loading.value = true;
  try {
    const [sched, library] = await Promise.all([fetchSessionSchedule(), fetchSessionLibrary()]);
    apply(sched);
    libraryIds.value = library.shows.map((s) => s.id);
    await loadBackups();
  } catch (err) {
    statusMsg.value = {
      kind: 'error',
      message: err instanceof Error ? err.message : 'Could not load schedule.',
    };
  } finally {
    loading.value = false;
  }
};

const onLoopModeChange = async () => {
  if (!SESSION_MODE) return;
  const next = selectedLoopMode.value;
  const prev = schedule.loopMode;
  if (next === prev) return;

  const confirmMsg =
    next === 'ha_automation'
      ? 'Switch to Home Assistant automation mode?\n\n' +
        'The MQTT publisher will stop. The HA loop stays off until you enable it (or use Start). ' +
        'You must Preview & apply if the loop is not already managed.'
      : 'Switch back to the HACLS MQTT publisher?\n\n' +
        'Disable the HA playlist-loop automation first. Enabling the publisher while the HA loop is on is blocked (dual-fire).';
  if (!window.confirm(confirmMsg)) {
    selectedLoopMode.value = prev;
    return;
  }

  modeSaving.value = true;
  statusMsg.value = null;
  try {
    // Never auto-enable on mode switch — keep current enabled flag as-is.
    const saved = await putSessionSchedule(scheduleForPut({ loopMode: next }), {
      confirmLoopMode: true,
    });
    apply({ ...schedule, ...saved, loopMode: saved.loopMode || next });
    statusMsg.value = {
      kind: 'success',
      message:
        next === 'ha_automation'
          ? 'Loop mode set to Home Assistant automation. Preview & apply when ready; enable stays as you set it.'
          : 'Loop mode set to HACLS MQTT publisher.',
    };
    if (next === 'ha_automation') {
      await loadBackups();
    } else {
      haPreview.value = null;
      backups.value = [];
    }
  } catch (err) {
    selectedLoopMode.value = prev;
    statusMsg.value = {
      kind: 'error',
      message: err instanceof Error ? err.message : 'Could not change loop mode.',
    };
  } finally {
    modeSaving.value = false;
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
    const saved = await putSessionSchedule(scheduleForPut());
    apply({ ...schedule, ...saved });
    statusMsg.value = {
      kind: 'success',
      message: isHaMode.value
        ? 'Playlist saved in HACLS. Use Preview & apply to update the HA automation.'
        : 'Schedule saved.',
    };
    if (isHaMode.value) {
      // Playlist change invalidates a prior preview SHA.
      haPreview.value = null;
      forceHandEditOverwrite.value = false;
    }
  } catch (err) {
    statusMsg.value = {
      kind: 'error',
      message: err instanceof Error ? err.message : 'Could not save schedule.',
    };
  } finally {
    saving.value = false;
  }
};

const runPreview = async () => {
  if (!SESSION_MODE) return;
  previewing.value = true;
  statusMsg.value = null;
  forceHandEditOverwrite.value = false;
  try {
    // Persist playlist first so preview uses the editor contents.
    const saved = await putSessionSchedule(scheduleForPut());
    apply({ ...schedule, ...saved });
    haPreview.value = await fetchSessionHaLoopPreview();
    statusMsg.value = {
      kind: 'info',
      message: 'Preview ready. Review adopt/create details, then apply to write the HA automation.',
    };
  } catch (err) {
    haPreview.value = null;
    statusMsg.value = {
      kind: 'error',
      message: err instanceof Error ? err.message : 'Could not preview the HA loop.',
    };
  } finally {
    previewing.value = false;
  }
};

const runApply = async () => {
  if (!SESSION_MODE || !haPreview.value || !canApplyHaLoop.value) return;
  const confirmMsg =
    haPreview.value.action === 'create'
      ? 'Create the HACLS-managed playlist-loop automation in Home Assistant?'
      : 'Apply the generated playlist loop to the adopted Home Assistant automation? A backup is taken first.';
  if (!window.confirm(confirmMsg)) return;

  applying.value = true;
  statusMsg.value = null;
  try {
    const hasDrift = haPreview.value.drift || schedule.haLoop?.drift;
    const result = await postSessionHaLoopApply({
      confirm: true,
      expectSha256: haPreview.value.expectSha256,
      forceHandEditOverwrite: hasDrift ? forceHandEditOverwrite.value : undefined,
      // BE does not auto-set loopMode; opt in so apply lands in ha_automation with enable left off.
      setLoopMode: true,
      forceOutsideWindow: schedule.forceOutsideWindow ? true : undefined,
    });
    if (result.schedule) apply(result.schedule);
    else await refresh();
    // Contract: do not auto-enable after apply — leave enabled as returned / operator-controlled.
    haPreview.value = null;
    forceHandEditOverwrite.value = false;
    await loadBackups();
    const warn = result.warnings?.[0] ? ` ${result.warnings[0]}` : '';
    const fallback = result.ok
      ? 'HA playlist loop applied. Enable the automation when you want the night to run.'
      : 'HA loop apply did not succeed.';
    statusMsg.value = {
      kind: result.ok ? 'success' : 'error',
      message: (result.message || fallback) + warn,
    };
  } catch (err) {
    statusMsg.value = {
      kind: 'error',
      message: err instanceof Error ? err.message : 'Could not apply the HA loop.',
    };
  } finally {
    applying.value = false;
  }
};

const runRestore = async (backup: SessionHaLoopBackupMeta) => {
  if (!SESSION_MODE) return;
  const expectSha =
    schedule.haLoop?.lastWrittenSha256 ||
    haPreview.value?.expectSha256 ||
    'absent';
  if (
    !window.confirm(
      `Restore backup ${backup.backupId}? This overwrites the live HA automation (same expectSha / running guards as apply).`,
    )
  ) {
    return;
  }
  restoringId.value = backup.backupId;
  statusMsg.value = null;
  try {
    const result = await postSessionHaLoopRestore({
      backupId: backup.backupId,
      expectSha256: expectSha,
      confirm: true,
    });
    if (result.schedule) apply(result.schedule);
    else await refresh();
    haPreview.value = null;
    statusMsg.value = {
      kind: result.ok ? 'success' : 'error',
      message: result.message || (result.ok ? 'Backup restored.' : 'Restore did not succeed.'),
    };
  } catch (err) {
    statusMsg.value = {
      kind: 'error',
      message: err instanceof Error ? err.message : 'Could not restore backup.',
    };
  } finally {
    restoringId.value = null;
  }
};

const startLoop = async () => {
  acting.value = true;
  try {
    await postSessionScheduleStart(false);
    statusMsg.value = {
      kind: 'success',
      message: isHaMode.value ? 'HA loop enable/start requested.' : 'Start requested.',
    };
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
    statusMsg.value = {
      kind: 'success',
      message: isHaMode.value ? 'HA loop disable requested.' : 'Stop requested.',
    };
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
.legacy-miss {
  margin: 12px 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}
.mode-section {
  margin: 18px 0 8px;
}
.mode-section h3 {
  margin: 0 0 8px;
  font-size: 15px;
}
.mode-fieldset {
  border: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.mode-option {
  display: flex;
  gap: 10px;
  align-items: flex-start;
  font-size: 14px;
  cursor: pointer;
}
.mode-option input {
  margin-top: 3px;
}
.mode-option strong {
  display: block;
}
.mode-desc {
  display: block;
  color: #a0a0a0;
  font-size: 12px;
  margin-top: 2px;
}
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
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
.hint.ha-safe {
  color: #8ff0b6;
}
.hint.enable-hint {
  margin: -8px 0 16px;
  font-size: 12px;
}
.ha-loop-meta {
  margin-top: 6px;
}
.ha-loop-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.drift-badge,
.blocked-badge {
  display: inline-block;
  padding: 1px 8px;
  border-radius: 4px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.02em;
  text-transform: uppercase;
}
.drift-badge {
  background: rgba(255, 180, 80, 0.2);
  color: #ffcc8a;
  border: 1px solid rgba(255, 180, 80, 0.35);
}
.blocked-badge {
  background: rgba(255, 120, 120, 0.15);
  color: #ffb4ac;
  border: 1px solid rgba(255, 120, 120, 0.3);
}
.checkbox {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 12px 0 18px;
  font-size: 14px;
}
.checkbox.force-overwrite {
  margin: 12px 0 4px;
  align-items: flex-start;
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
.ha-apply-section {
  margin-top: 22px;
  padding-top: 8px;
  border-top: 1px solid rgba(255, 255, 255, 0.08);
}
.preview-card {
  margin-top: 10px;
  padding: 12px 14px;
  background: rgba(120, 160, 220, 0.06);
  border: 1px solid rgba(140, 180, 240, 0.22);
  border-radius: 8px;
  font-size: 13px;
}
.preview-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}
.preview-msg {
  margin: 0 0 8px;
  color: #c8d0e0;
}
.preview-meta {
  margin: 0;
  padding-left: 18px;
  color: #c8d0e0;
}
.duration-list {
  margin: 4px 0 0;
  padding-left: 18px;
}
.backup-block {
  margin-top: 16px;
  font-size: 13px;
}
.backup-block strong {
  display: block;
  margin-bottom: 6px;
}
.backup-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.backup-row {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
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
