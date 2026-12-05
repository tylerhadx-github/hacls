<template>
  <div v-if="visible" class="checklist-banner" role="region" aria-label="First-run checklist">
    <div class="checklist-body">
      <h3>Welcome — finish setup</h3>
      <p>A short checklist before the nightly show. You can dismiss this and reopen it from Settings.</p>
      <ol>
        <li :class="{ done: checks.library }">
          Import or save a show in the <button type="button" class="link" @click="go('library')">Library</button>
        </li>
        <li :class="{ done: checks.mappings }">
          Confirm song mappings (Library / <code>config/hacls/song-mappings.json</code>)
        </li>
        <li :class="{ done: checks.publicUrl }">
          Open the public page URL (<code>/hacls_static/public/</code> or your Configure URL)
        </li>
        <li :class="{ done: checks.schedule }">
          Enable the schedule when ready in
          <button type="button" class="link" @click="go('schedule')">Schedule</button>
        </li>
        <li>Host needs <code>ffmpeg</code> on PATH for song analysis</li>
      </ol>
      <div class="actions">
        <button type="button" @click="markComplete">Mark setup complete</button>
        <button type="button" class="secondary" @click="dismiss">Dismiss for now</button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import {
  SESSION_MODE,
  fetchSessionConfig,
  fetchSessionLibrary,
  fetchSessionMappings,
  fetchSessionSchedule,
  putSessionConfig,
} from '../services/haSessionApi';

const DISMISS_KEY = 'hacls_setup_checklist_dismissed';

const emit = defineEmits<{ (e: 'goto-tab', tab: string): void }>();

const setupComplete = ref(true);
const dismissed = ref(false);
const checks = reactive({
  library: false,
  mappings: false,
  publicUrl: false,
  schedule: false,
});

const visible = computed(() => SESSION_MODE && !setupComplete.value && !dismissed.value);

const go = (tab: string) => emit('goto-tab', tab);

const dismiss = () => {
  dismissed.value = true;
  try {
    localStorage.setItem(DISMISS_KEY, '1');
  } catch {
    // preference simply is not remembered
  }
};

const markComplete = async () => {
  setupComplete.value = true;
  dismiss();
  if (!SESSION_MODE) return;
  try {
    const current = await fetchSessionConfig();
    await putSessionConfig({ ...current, setupComplete: true });
  } catch {
    // API may 404 during parallel merge; local dismiss still applies
  }
};

onMounted(async () => {
  try {
    dismissed.value = localStorage.getItem(DISMISS_KEY) === '1';
  } catch {
    dismissed.value = false;
  }
  if (!SESSION_MODE) return;
  try {
    const config = await fetchSessionConfig();
    setupComplete.value = config.setupComplete === true;
    if (typeof config.player_url === 'string' && config.player_url) checks.publicUrl = true;
    if (typeof config.domain === 'string' && config.domain) checks.publicUrl = true;
  } catch {
    setupComplete.value = false;
  }
  try {
    const library = await fetchSessionLibrary();
    checks.library = library.shows.length > 0;
  } catch {
    checks.library = false;
  }
  try {
    const mappings = await fetchSessionMappings();
    checks.mappings = mappings.length > 0;
  } catch {
    checks.mappings = false;
  }
  try {
    const schedule = await fetchSessionSchedule();
    checks.schedule = schedule.enabled && schedule.playlist.length > 0;
  } catch {
    checks.schedule = false;
  }
});
</script>

<style scoped>
.checklist-banner {
  position: sticky;
  top: 0;
  z-index: 30;
  background: linear-gradient(135deg, rgba(40, 55, 100, 0.97), rgba(30, 40, 70, 0.97));
  border-bottom: 1px solid rgba(255, 255, 255, 0.12);
  padding: 14px 16px;
}
.checklist-body {
  max-width: 900px;
  margin: 0 auto;
}
h3 {
  margin-bottom: 4px;
  font-size: 16px;
}
p {
  color: #b0b8c8;
  font-size: 13px;
  margin-bottom: 10px;
}
ol {
  margin: 0 0 12px 1.2em;
  font-size: 13px;
  color: #d0d6e2;
}
li {
  margin: 4px 0;
}
li.done {
  color: #8ff0b6;
  text-decoration: line-through;
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
button.link {
  background: none;
  border: none;
  color: #9eb6ff;
  padding: 0;
  font: inherit;
  text-decoration: underline;
  cursor: pointer;
  box-shadow: none;
  transform: none;
}
button.link:hover {
  transform: none;
  box-shadow: none;
  color: #c5d2ff;
}
code {
  font-size: 12px;
}
</style>
