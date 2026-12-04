<template>
  <div class="script-manager-container">
    <div class="card">
      <h2>Home Assistant Script Manager</h2>
      <p class="description">
        Connect to Home Assistant to load, edit, and manage your existing light show scripts.
      </p>

      <!-- Connection Configuration -->
      <div class="connection-section">
        <h3>Connection Settings</h3>
        <div class="form-group">
          <label>Home Assistant URL</label>
          <input
            v-model="haConfig.url"
            type="text"
            :placeholder="defaultHaUrl"
            @input="saveConfig"
          />
          <small>
            Your Home Assistant instance URL
            <br>
            <strong>Note:</strong> In development, requests are proxied through Vite to avoid CORS issues.
            The URL is still needed for production builds.
          </small>
        </div>

        <div class="form-group">
          <label>Access Token</label>
          <input
            v-model="haConfig.token"
            type="password"
            placeholder="Enter your long-lived access token"
            @input="saveConfig"
          />
          <small>
            Create one in Home Assistant: Profile → Long-Lived Access Tokens
          </small>
        </div>

        <div class="connection-actions">
          <button @click="testConnection" class="test-button" :disabled="testing">
            {{ testing ? 'Testing...' : '🔌 Test Connection' }}
          </button>
          <button @click="loadScripts" class="load-button" :disabled="!isConnected || loading">
            {{ loading ? 'Loading...' : '📥 Load Scripts' }}
          </button>
        </div>

        <div v-if="connectionStatus" class="connection-status" :class="connectionStatus.success ? 'success' : 'error'">
          {{ connectionStatus.message }}
        </div>
      </div>

      <!-- Scripts List -->
      <div v-if="scripts.length > 0" class="scripts-section">
        <h3>Available Scripts ({{ scripts.length }})</h3>
        <div class="scripts-list">
          <div
            v-for="script in scripts"
            :key="script.entity_id"
            class="script-item"
          >
            <div class="script-info">
              <div class="script-name">
                <strong>{{ script.attributes.alias || script.entity_id }}</strong>
                <span class="script-id">{{ script.entity_id }}</span>
              </div>
              <div class="script-meta">
                <span class="badge" :class="script.state === 'on' ? 'active' : 'idle'">
                  {{ script.state === 'on' ? 'Running' : 'Idle' }}
                </span>
                <span v-if="script.attributes.last_triggered" class="last-triggered">
                  Last: {{ formatDate(script.attributes.last_triggered) }}
                </span>
              </div>
            </div>
            <div class="script-actions">
              <button @click="loadScriptIntoEditor(script)" class="action-button load">
                📝 Load & Edit
              </button>
              <button @click="triggerScript(script.entity_id)" class="action-button trigger">
                ▶️ Test
              </button>
            </div>
          </div>
        </div>
      </div>

      <div v-else-if="isConnected && !loading" class="no-scripts">
        <p>No scripts found in Home Assistant.</p>
        <p class="hint">Create scripts using the YAML Exporter, then reload them here.</p>
      </div>

      <!-- Manual YAML Import -->
      <div class="manual-import-section">
        <h3>Manual YAML Import</h3>
        <p class="description">
          If you can't load scripts automatically, paste the script YAML here:
        </p>
        <textarea
          v-model="manualYaml"
          placeholder="Paste Home Assistant script YAML here..."
          class="yaml-input"
          rows="10"
        ></textarea>
        <button @click="parseManualYaml" class="parse-button" :disabled="!manualYaml.trim()">
          📥 Parse & Load into Editor
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, onMounted } from 'vue';
import { homeAssistantService, type HomeAssistantScript } from '../services/homeAssistantService';
import { ScriptParser } from '../services/scriptParser';
import { applyParsedShow } from '../services/showImportService';
import { useLightsStore } from '../stores/lightsStore';

const lightsStore = useLightsStore();

const defaultHaUrl = import.meta.env.VITE_HA_URL || 'http://localhost:8123';

const haConfig = ref({
  url: defaultHaUrl,
  token: ''
});

const isConnected = ref(false);
const testing = ref(false);
const loading = ref(false);
const connectionStatus = ref<{ success: boolean; message: string } | null>(null);
const scripts = ref<HomeAssistantScript[]>([]);
const manualYaml = ref('');

const scriptParser = new ScriptParser();

onMounted(() => {
  // Load saved config
  const saved = homeAssistantService.loadConfigFromStorage();
  if (saved) {
    haConfig.value = saved;
    homeAssistantService.initialize(haConfig.value);
    isConnected.value = true;
  }
});

const saveConfig = () => {
  homeAssistantService.saveConfigToStorage(haConfig.value);
};

const testConnection = async () => {
  testing.value = true;
  connectionStatus.value = null;

  try {
    homeAssistantService.initialize(haConfig.value);
    const result = await homeAssistantService.testConnection();
    connectionStatus.value = result;
    isConnected.value = result.success;
  } catch (error: any) {
    connectionStatus.value = {
      success: false,
      message: `Error: ${error.message}`
    };
    isConnected.value = false;
  } finally {
    testing.value = false;
  }
};

const loadScripts = async () => {
  loading.value = true;
  scripts.value = [];

  try {
    const loadedScripts = await homeAssistantService.getScripts();
    // Filter for light show scripts (those with "light_show" in the name or alias)
    scripts.value = loadedScripts.filter(script => {
      const alias = (script.attributes.alias || '').toLowerCase();
      const entityId = script.entity_id.toLowerCase();
      return alias.includes('light show') || 
             alias.includes('light_show') ||
             entityId.includes('light_show') ||
             alias.includes('christmas');
    });
  } catch (error: any) {
    connectionStatus.value = {
      success: false,
      message: `Failed to load scripts: ${error.message}`
    };
  } finally {
    loading.value = false;
  }
};

const loadScriptIntoEditor = async (script: HomeAssistantScript) => {
  try {
    const config = await homeAssistantService.getScriptConfig(script.entity_id);
    const parsed = scriptParser.parseHaScriptSequence(
      config.alias ?? script.attributes.alias ?? script.entity_id,
      config.sequence,
      lightsStore.lights
    );
    const summary = await applyParsedShow(parsed);
    alert(`Loaded script "${summary.title}"\n` +
          `${summary.effectCount} effects, ${summary.lightCount} lights, ` +
          `${summary.duration.toFixed(1)}s duration`);
  } catch (error: any) {
    alert(`Failed to load script: ${error.message}`);
  }
};

const parseManualYaml = async () => {
  if (!manualYaml.value.trim()) return;

  try {
    const parsed = scriptParser.parseScriptYaml(manualYaml.value, lightsStore.lights);
    const summary = await applyParsedShow(parsed);
    alert(`Parsed script "${summary.title}"\n` +
          `${summary.effectCount} effects, ${summary.lightCount} lights, ` +
          `${summary.duration.toFixed(1)}s duration`);

    manualYaml.value = '';
  } catch (error: any) {
    alert(`Failed to parse YAML: ${error.message}`);
  }
};

const triggerScript = async (entityId: string) => {
  try {
    await homeAssistantService.triggerScript(entityId);
    alert('Script triggered successfully!');
  } catch (error: any) {
    alert(`Failed to trigger script: ${error.message}`);
  }
};

const formatDate = (dateString: string) => {
  try {
    const date = new Date(dateString);
    return date.toLocaleString();
  } catch {
    return dateString;
  }
};
</script>

<style scoped>
.script-manager-container {
  padding: 20px;
  max-width: 1200px;
  margin: 0 auto;
}

.card {
  background: white;
  border-radius: 8px;
  padding: 24px;
  box-shadow: 0 2px 4px rgba(0, 0, 0, 0.1);
}

h2 {
  margin-top: 0;
  color: #333;
}

h3 {
  margin-top: 24px;
  margin-bottom: 16px;
  color: #555;
  border-bottom: 2px solid #eee;
  padding-bottom: 8px;
}

.description {
  color: #666;
  margin-bottom: 20px;
}

.form-group {
  margin-bottom: 16px;
}

.form-group label {
  display: block;
  margin-bottom: 4px;
  font-weight: 500;
  color: #333;
}

.form-group input {
  width: 100%;
  padding: 8px 12px;
  border: 1px solid #ddd;
  border-radius: 4px;
  font-size: 14px;
}

.form-group small {
  display: block;
  margin-top: 4px;
  color: #666;
  font-size: 12px;
}

.connection-actions {
  display: flex;
  gap: 12px;
  margin-top: 16px;
}

.test-button,
.load-button {
  padding: 10px 20px;
  border: none;
  border-radius: 4px;
  cursor: pointer;
  font-size: 14px;
  font-weight: 500;
}

.test-button {
  background: #4CAF50;
  color: white;
}

.test-button:hover:not(:disabled) {
  background: #45a049;
}

.load-button {
  background: #2196F3;
  color: white;
}

.load-button:hover:not(:disabled) {
  background: #0b7dda;
}

.test-button:disabled,
.load-button:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.connection-status {
  margin-top: 12px;
  padding: 12px;
  border-radius: 4px;
  font-size: 14px;
}

.connection-status.success {
  background: #d4edda;
  color: #155724;
  border: 1px solid #c3e6cb;
}

.connection-status.error {
  background: #f8d7da;
  color: #721c24;
  border: 1px solid #f5c6cb;
}

.scripts-section {
  margin-top: 32px;
}

.scripts-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.script-item {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 16px;
  border: 1px solid #ddd;
  border-radius: 4px;
  background: #f9f9f9;
}

.script-info {
  flex: 1;
}

.script-name {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-bottom: 8px;
}

.script-name strong {
  font-size: 16px;
  color: #333;
}

.script-id {
  font-size: 12px;
  color: #666;
  font-family: monospace;
}

.script-meta {
  display: flex;
  gap: 12px;
  align-items: center;
}

.badge {
  padding: 4px 8px;
  border-radius: 12px;
  font-size: 12px;
  font-weight: 500;
}

.badge.active {
  background: #4CAF50;
  color: white;
}

.badge.idle {
  background: #e0e0e0;
  color: #666;
}

.last-triggered {
  font-size: 12px;
  color: #666;
}

.script-actions {
  display: flex;
  gap: 8px;
}

.action-button {
  padding: 8px 16px;
  border: none;
  border-radius: 4px;
  cursor: pointer;
  font-size: 14px;
}

.action-button.load {
  background: #2196F3;
  color: white;
}

.action-button.load:hover {
  background: #0b7dda;
}

.action-button.trigger {
  background: #FF9800;
  color: white;
}

.action-button.trigger:hover {
  background: #f57c00;
}

.no-scripts {
  margin-top: 24px;
  padding: 24px;
  text-align: center;
  color: #666;
  background: #f5f5f5;
  border-radius: 4px;
}

.hint {
  margin-top: 8px;
  font-size: 14px;
  color: #999;
}

.manual-import-section {
  margin-top: 32px;
  padding-top: 24px;
  border-top: 2px solid #eee;
}

.yaml-input {
  width: 100%;
  padding: 12px;
  border: 1px solid #ddd;
  border-radius: 4px;
  font-family: monospace;
  font-size: 12px;
  resize: vertical;
  margin-bottom: 12px;
}

.parse-button {
  padding: 10px 20px;
  background: #9C27B0;
  color: white;
  border: none;
  border-radius: 4px;
  cursor: pointer;
  font-size: 14px;
  font-weight: 500;
}

.parse-button:hover:not(:disabled) {
  background: #7b1fa2;
}

.parse-button:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
</style>

