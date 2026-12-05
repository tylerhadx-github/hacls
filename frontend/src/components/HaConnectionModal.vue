<template>
  <div class="ha-modal-overlay" @click.self="emit('close')">
    <div class="ha-modal" role="dialog" aria-modal="true" aria-label="Home Assistant connection">
      <div class="ha-modal-header">
        <h3>⚙️ Home Assistant Connection</h3>
        <button class="ha-modal-close" aria-label="Close" @click="emit('close')">×</button>
      </div>
      <div class="ha-modal-body">
        <div v-if="SESSION_MODE" class="session-note">
          You're viewing the Designer inside Home Assistant, so HACLS uses your existing Home Assistant login.
          Lights, switches and scripts load through the integration — no URL or token to paste.
        </div>
        <template v-else>
        <div class="form-group">
          <label for="ha-url">Home Assistant URL</label>
          <input id="ha-url" v-model.trim="url" type="url" :placeholder="urlPlaceholder" autocomplete="off" />
          <small>Example: http://homeassistant.local:8123</small>
        </div>
        <div class="form-group">
          <label for="ha-token">Long-Lived Access Token</label>
          <input
            id="ha-token"
            v-model.trim="token"
            type="password"
            placeholder="Paste a token from your HA profile"
            autocomplete="off"
          />
          <small v-if="usingEnvToken">Using the token from <code>frontend/.env.local</code> (kept on the dev server, not in this browser).</small>
          <small v-else>Stored only in this browser's local storage. Create one in HA: Profile → Security → Long-Lived Access Tokens.</small>
        </div>
        <p class="ha-note">
          While developing (<code>yarn dev</code>) requests go through the Vite proxy. In a built app, Home Assistant must allow
          this origin via CORS.
        </p>
        </template>
        <div v-if="status" class="ha-status" :class="status.kind">{{ status.message }}</div>
      </div>
      <div class="ha-modal-footer">
        <button class="secondary" :disabled="(!SESSION_MODE && !canSubmit) || testing" @click="testConnection">
          {{ testing ? '⏳ Testing…' : '🔌 Test Connection' }}
        </button>
        <button :disabled="!SESSION_MODE && !canSubmit" @click="save">💾 Save</button>
        <button class="secondary" @click="emit('close')">Close</button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { DEV_ENV_TOKEN, homeAssistantService } from '../services/homeAssistantService';
import { SESSION_MODE, fetchSessionHealth } from '../services/haSessionApi';

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'saved'): void;
}>();

const urlPlaceholder = import.meta.env.VITE_HA_URL || 'http://homeassistant.local:8123';
const url = ref('');
const token = ref('');
const testing = ref(false);
const status = ref<{ kind: 'success' | 'error' | 'info'; message: string } | null>(null);

const usingEnvToken = computed(() => token.value === DEV_ENV_TOKEN && import.meta.env.DEV && __HA_DEV_TOKEN_SET__);
const canSubmit = computed(() => url.value.trim() !== '' && token.value.trim() !== '');

const normalisedConfig = () => ({
  url: url.value.trim().replace(/\/+$/, ''),
  token: token.value.trim()
});

onMounted(() => {
  if (SESSION_MODE) {
    homeAssistantService.initializeSession();
    return;
  }
  const saved = homeAssistantService.loadConfigFromStorage();
  if (saved) {
    url.value = saved.url ?? '';
    token.value = saved.token ?? '';
  }
});

const testConnection = async () => {
  if (!SESSION_MODE && !canSubmit.value) return;
  testing.value = true;
  status.value = null;
  try {
    if (SESSION_MODE) {
      homeAssistantService.initializeSession();
      await fetchSessionHealth();
      status.value = { kind: 'success', message: 'Connected via your Home Assistant login' };
      return;
    }
    homeAssistantService.initialize(normalisedConfig());
    const result = await homeAssistantService.testConnection();
    status.value = {
      kind: result.success ? 'success' : 'error',
      message: result.success ? `${result.message}${result.version ? ` — ${result.version}` : ''}` : result.message
    };
  } catch (error) {
    let message = error instanceof Error ? error.message : 'Connection test failed.';
    if (SESSION_MODE && /401/.test(message)) {
      message =
        'Home Assistant did not accept this browser session (401). Reload Home Assistant so HACLS can use your login token, or open the panel from the same host you signed in on.';
    }
    status.value = { kind: 'error', message };
  } finally {
    testing.value = false;
  }
};

const save = () => {
  if (SESSION_MODE) {
    homeAssistantService.initializeSession();
    status.value = { kind: 'success', message: 'Connected via your Home Assistant login' };
    emit('saved');
    return;
  }
  if (!canSubmit.value) return;
  const config = normalisedConfig();
  homeAssistantService.saveConfigToStorage(config);
  homeAssistantService.initialize(config);
  status.value = { kind: 'success', message: 'Saved. Connection details are stored in this browser.' };
  emit('saved');
};
</script>

<style scoped>
.ha-modal-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.7);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  z-index: 2000;
}

.ha-modal {
  background: #1a1a1a;
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 12px;
  width: 100%;
  max-width: 480px;
  max-height: 92vh;
  display: flex;
  flex-direction: column;
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.5);
}

.ha-modal-header,
.ha-modal-footer {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 14px 18px;
}

.ha-modal-header {
  justify-content: space-between;
  border-bottom: 1px solid rgba(255, 255, 255, 0.1);
}

.ha-modal-header h3 {
  margin: 0;
  font-size: 18px;
}

.ha-modal-footer {
  flex-wrap: wrap;
  justify-content: flex-end;
  border-top: 1px solid rgba(255, 255, 255, 0.1);
}

.ha-modal-close {
  background: none;
  font-size: 26px;
  padding: 0 8px;
  color: #a0a0a0;
}

.ha-modal-body {
  padding: 18px;
  overflow-y: auto;
}

.ha-modal-body input {
  width: 100%;
}

.form-group small {
  display: block;
  color: #a0a0a0;
  font-size: 11px;
  margin-top: 4px;
}

.ha-note,
.session-note {
  font-size: 12px;
  color: #a0a0a0;
  line-height: 1.5;
}

.session-note {
  color: #c8c8c8;
}

.ha-note code {
  background: rgba(255, 255, 255, 0.08);
  padding: 1px 4px;
  border-radius: 3px;
}

.ha-status {
  margin-top: 12px;
  padding: 10px 12px;
  border-radius: 6px;
  font-size: 13px;
  word-break: break-word;
}

.ha-status.success {
  background: rgba(46, 204, 113, 0.1);
  border: 1px solid rgba(46, 204, 113, 0.3);
  color: #2ecc71;
}

.ha-status.error {
  background: rgba(231, 76, 60, 0.1);
  border: 1px solid rgba(231, 76, 60, 0.3);
  color: #e74c3c;
}

.ha-status.info {
  background: rgba(102, 126, 234, 0.1);
  border: 1px solid rgba(102, 126, 234, 0.3);
  color: #a8b4f0;
}
</style>
