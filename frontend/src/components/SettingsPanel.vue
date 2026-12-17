<template>
  <div class="panel-page">
    <header class="panel-header">
      <h2>Settings</h2>
      <p>Installation settings for MQTT, access, audio serving, house pack, and the show window.</p>
    </header>

    <p v-if="!SESSION_MODE" class="hint">Settings sync with Home Assistant only in the HACLS panel. House pack selection still applies locally.</p>
    <p v-if="loadError" class="status error" role="alert">{{ loadError }}</p>
    <p v-if="saveStatus" class="status" :class="saveStatus.kind" role="status">{{ saveStatus.message }}</p>

    <form class="settings-form" @submit.prevent="save">
      <fieldset>
        <legend>Access</legend>
        <label>
          MQTT play topic
          <input v-model="form.mqtt_play_topic" type="text" maxlength="128" autocomplete="off" />
        </label>
        <label>
          Access mode
          <select v-model="form.access_mode">
            <option value="lan">LAN only</option>
            <option value="own_domain">Own domain</option>
            <option value="cloudflare_tunnel">Cloudflare Tunnel</option>
          </select>
        </label>
        <p class="field-hint">
          <strong>Own domain</strong> (DDNS + reverse proxy or port forward to Home Assistant) is the path for visitor
          <strong>audio</strong> with <code>audioServing: public_ok</code>.
          <strong>Cloudflare Tunnel</strong> (free plan) is fine for the page and now-playing JSON only — song audio is forced off.
          <strong>LAN only</strong> keeps the page on your network; use <code>lan_only</code> or <code>public_ok</code> for local audio.
        </p>
        <label>
          Domain / public hostname
          <input v-model="form.domain" type="text" autocomplete="off" placeholder="lights.example.com" />
        </label>
        <label>
          Player / public URL (display)
          <input v-model="form.player_url" type="text" autocomplete="off" placeholder="https://… or http://192.168…" />
        </label>
        <p class="field-hint">Suggested public SPA path on this HA host: <code>/hacls_static/public/</code></p>
        <label class="checkbox">
          <input v-model="form.visitorPageEnabled" type="checkbox" />
          Enable visitor page
        </label>
        <p class="field-hint">
          Off by default. When enabled, visitors need the tokenized URL below. Regenerating the token breaks old links.
        </p>
        <label v-if="form.visitorPageEnabled">
          Visitor URL
          <input :value="visitorUrl" type="text" readonly />
        </label>
        <button
          v-if="SESSION_MODE && form.visitorPageEnabled"
          type="button"
          class="secondary"
          :disabled="saving"
          @click="regenerateVisitorToken"
        >
          Regenerate visitor token
        </button>
      </fieldset>

      <fieldset>
        <legend>Audio &amp; house</legend>
        <label>
          Audio serving
          <select v-model="form.audioServing">
            <option value="off">Off (title/progress only)</option>
            <option value="lan_only">LAN only</option>
            <option value="public_ok">Public OK</option>
          </select>
        </label>
        <p class="field-hint">
          Default is off (title and progress only). Use <strong>LAN only</strong> for devices on your home network.
          Use <strong>Public OK</strong> only with <strong>Own domain</strong> (or LAN) when you accept hosting song audio on your hostname —
          not available with Cloudflare Tunnel on the free plan (save will reset to off).
        </p>
        <p v-if="form.access_mode === 'cloudflare_tunnel' && form.audioServing !== 'off'" class="warn">
          Cloudflare Tunnel access forces audioServing off (free-plan terms; client IP checks are unreliable behind the tunnel).
        </p>
        <label>
          House pack
          <select v-model="form.housePackId" @change="onPackPicked">
            <option v-for="pack in packs" :key="pack.id" :value="pack.id">{{ pack.name }}</option>
          </select>
        </label>
      </fieldset>

      <fieldset>
        <legend>Show window</legend>
        <label>
          Start mode
          <select v-model="startMode">
            <option value="sunset">Sunset</option>
            <option value="clock">Clock</option>
          </select>
        </label>
        <label v-if="startMode === 'sunset'">
          Sunset offset (minutes)
          <input v-model.number="form.showWindow.start.offsetMinutes" type="number" min="-180" max="180" />
        </label>
        <label v-else>
          Start time (HH:MM:SS)
          <input v-model="clockStart" type="text" pattern="([01]\d|2[0-3]):[0-5]\d:[0-5]\d" placeholder="17:30:00" />
        </label>
        <label>
          End time (HH:MM:SS)
          <input v-model="form.showWindow.end" type="text" placeholder="22:00:00" />
        </label>
        <label>
          Guard lead (minutes)
          <input v-model.number="form.showWindow.guardLeadMinutes" type="number" min="0" max="120" />
        </label>
        <label>
          Gap between songs (seconds)
          <input v-model.number="form.gapSeconds" type="number" min="0" max="60" />
        </label>
        <label>
          Light startup offset (seconds)
          <input v-model.number="form.lightStartupOffsetSeconds" type="number" min="0" max="30" step="0.1" />
        </label>
      </fieldset>

      <fieldset>
        <legend>Paths (read-only)</legend>
        <ul class="path-list">
          <li><code>config/hacls/settings.json</code></li>
          <li><code>config/hacls/schedule.json</code></li>
          <li><code>config/hacls/library/</code></li>
          <li><code>config/hacls/song-mappings.json</code></li>
        </ul>
        <label class="checkbox">
          <input v-model="form.setupComplete" type="checkbox" />
          Setup complete (dismisses the first-run checklist)
        </label>
      </fieldset>

      <div class="actions">
        <button type="submit" :disabled="saving">{{ saving ? 'Saving…' : 'Save settings' }}</button>
        <button type="button" class="secondary" :disabled="loading" @click="load">↻ Reload</button>
      </div>
    </form>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import {
  SESSION_MODE,
  fetchSessionConfig,
  postSessionVisitorToken,
  putSessionConfig,
  type AudioServingMode,
} from '../services/haSessionApi';
import {
  BUNDLED_HOUSE_PACKS,
  housePackState,
  refreshHousePacks,
  setHousePackId,
} from '../services/housePackService';

const packs = computed(() => (housePackState.packs.length > 0 ? housePackState.packs : BUNDLED_HOUSE_PACKS));

const loading = ref(false);
const saving = ref(false);
const loadError = ref('');
const saveStatus = ref<{ kind: 'success' | 'error'; message: string } | null>(null);

const form = reactive({
  mqtt_play_topic: 'christmas/lights/play',
  access_mode: 'lan',
  domain: '',
  player_url: '',
  audioServing: 'off' as AudioServingMode,
  housePackId: housePackState.packId,
  showWindow: {
    start: { mode: 'sunset' as string, offsetMinutes: 0, time: '17:30:00' },
    end: '22:00:00',
    guardLeadMinutes: 15,
  },
  gapSeconds: 5,
  lightStartupOffsetSeconds: 2,
  setupComplete: false,
  visitorPageEnabled: false,
  visitorPageUrl: '',
});

const startMode = computed({
  get: () => (form.showWindow.start.mode === 'clock' ? 'clock' : 'sunset'),
  set: (mode: string) => {
    form.showWindow.start.mode = mode;
  },
});

const visitorUrl = computed(() => form.visitorPageUrl || '');

const clockStart = computed({
  get: () => form.showWindow.start.time || '17:30:00',
  set: (time: string) => {
    form.showWindow.start.time = time;
  },
});

const onPackPicked = () => {
  setHousePackId(form.housePackId);
};

const applyConfig = (data: Record<string, unknown>) => {
  if (typeof data.mqtt_play_topic === 'string') form.mqtt_play_topic = data.mqtt_play_topic;
  else if (data.mqtt && typeof data.mqtt === 'object') {
    const topic = (data.mqtt as { playTopic?: unknown }).playTopic;
    if (typeof topic === 'string') form.mqtt_play_topic = topic;
  }
  if (typeof data.access_mode === 'string') form.access_mode = data.access_mode;
  if (typeof data.domain === 'string') form.domain = data.domain;
  if (typeof data.player_url === 'string') form.player_url = data.player_url;
  if (data.audioServing === 'off' || data.audioServing === 'lan_only' || data.audioServing === 'public_ok') {
    form.audioServing = data.audioServing;
  }
  if (typeof data.housePackId === 'string' && data.housePackId) {
    form.housePackId = data.housePackId;
    setHousePackId(data.housePackId);
  }
  if (typeof data.gapSeconds === 'number') form.gapSeconds = data.gapSeconds;
  if (typeof data.lightStartupOffsetSeconds === 'number') form.lightStartupOffsetSeconds = data.lightStartupOffsetSeconds;
  if (typeof data.setupComplete === 'boolean') form.setupComplete = data.setupComplete;
  form.visitorPageEnabled = data.visitorPageEnabled === true;
  form.visitorPageUrl = typeof data.visitorPageUrl === 'string' ? data.visitorPageUrl : '';
  const sw = data.showWindow;
  if (sw && typeof sw === 'object') {
    const win = sw as Record<string, unknown>;
    if (typeof win.end === 'string') form.showWindow.end = win.end;
    if (typeof win.guardLeadMinutes === 'number') form.showWindow.guardLeadMinutes = win.guardLeadMinutes;
    const start = win.start;
    if (start && typeof start === 'object') {
      const st = start as Record<string, unknown>;
      if (st.mode === 'clock' || st.mode === 'sunset') form.showWindow.start.mode = st.mode;
      if (typeof st.offsetMinutes === 'number') form.showWindow.start.offsetMinutes = st.offsetMinutes;
      if (typeof st.time === 'string') form.showWindow.start.time = st.time;
    }
  }
};

const load = async () => {
  loading.value = true;
  loadError.value = '';
  await refreshHousePacks();
  form.housePackId = housePackState.packId;
  if (!SESSION_MODE) {
    loading.value = false;
    return;
  }
  try {
    const data = await fetchSessionConfig();
    applyConfig(data);
  } catch (err) {
    loadError.value =
      err instanceof Error
        ? `${err.message} — local pack selection still works; settings will save when the API is available.`
        : 'Could not load settings.';
  } finally {
    loading.value = false;
  }
};

const save = async () => {
  setHousePackId(form.housePackId);
  if (!SESSION_MODE) {
    saveStatus.value = { kind: 'success', message: 'House pack saved in this browser.' };
    return;
  }
  if (form.access_mode === 'cloudflare_tunnel' && form.audioServing !== 'off') {
    form.audioServing = 'off';
    saveStatus.value = {
      kind: 'error',
      message: 'With Cloudflare Tunnel, audioServing must be off. It was reset for you.',
    };
    return;
  }
  saving.value = true;
  saveStatus.value = null;
  try {
    const body: Record<string, unknown> = {
      version: 1,
      setupComplete: form.setupComplete,
      housePackId: form.housePackId,
      audioServing: form.audioServing,
      showWindow: {
        start:
          startMode.value === 'clock'
            ? { mode: 'clock', time: clockStart.value }
            : { mode: 'sunset', offsetMinutes: form.showWindow.start.offsetMinutes || 0 },
        end: form.showWindow.end,
        guardLeadMinutes: form.showWindow.guardLeadMinutes,
      },
      gapSeconds: form.gapSeconds,
      lightStartupOffsetSeconds: form.lightStartupOffsetSeconds,
      mqtt_play_topic: form.mqtt_play_topic,
      access_mode: form.access_mode,
      domain: form.domain,
      player_url: form.player_url,
      visitorPageEnabled: form.visitorPageEnabled,
    };
    const saved = await putSessionConfig(body);
    applyConfig(saved as Record<string, unknown>);
    saveStatus.value = { kind: 'success', message: 'Settings saved.' };
  } catch (err) {
    saveStatus.value = {
      kind: 'error',
      message: err instanceof Error ? err.message : 'Could not save settings.',
    };
  } finally {
    saving.value = false;
  }
};

const regenerateVisitorToken = async () => {
  if (!SESSION_MODE) return;
  saving.value = true;
  saveStatus.value = null;
  try {
    const saved = await postSessionVisitorToken();
    applyConfig(saved);
    saveStatus.value = { kind: 'success', message: 'Visitor token regenerated. Share the new URL.' };
  } catch (err) {
    saveStatus.value = {
      kind: 'error',
      message: err instanceof Error ? err.message : 'Could not regenerate the visitor token.',
    };
  } finally {
    saving.value = false;
  }
};

onMounted(() => {
  void load();
});
</script>

<style scoped>
.panel-page {
  max-width: 720px;
  margin: 0 auto;
  padding: 24px 16px 40px;
}
.panel-header h2 {
  margin-bottom: 6px;
}
.panel-header p,
.hint,
.field-hint {
  color: #a0a0a0;
  font-size: 14px;
}
.hint {
  margin-bottom: 12px;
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
.warn {
  color: #ffcc80;
  font-size: 13px;
  margin: 4px 0 12px;
}
.settings-form {
  display: flex;
  flex-direction: column;
  gap: 18px;
  margin-top: 16px;
}
fieldset {
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 8px;
  padding: 14px 16px 16px;
}
legend {
  padding: 0 6px;
  color: #c8d0e0;
  font-size: 13px;
}
label {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 12px;
  font-size: 13px;
}
label.checkbox {
  flex-direction: row;
  align-items: center;
  gap: 8px;
  margin-top: 14px;
}
.path-list {
  list-style: none;
  margin-top: 8px;
  font-size: 13px;
  color: #a0a0a0;
}
.path-list li {
  margin: 4px 0;
}
.actions {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
}
code {
  font-size: 12px;
}
</style>
