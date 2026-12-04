<template>
  <div class="yaml-exporter-container">
    <div class="card">
      <h2>Export to Home Assistant</h2>
      <p class="description">
        Configure your automation settings and export the YAML code to use in Home Assistant.
      </p>

      <div class="export-config">
        <div class="form-group">
          <label>Script Name</label>
          <input
            v-model="config.scriptName"
            type="text"
            placeholder="12 Days Redneck"
          />
          <small>A friendly name for your light show</small>
        </div>

        <div class="form-group">
          <label>MQTT Topic</label>
          <input
            v-model="config.mqttTopic"
            type="text"
            :placeholder="installation.mqtt.playTopic"
          />
          <small>The MQTT topic that will trigger this automation</small>
        </div>

        <div class="form-group">
          <label>Export Mode</label>
          <select v-model="exportMode" class="export-mode-select">
            <option value="single">Single Script (Current)</option>
            <option value="per-light">Per-Light Scripts (Scalable)</option>
            <option value="two-lane">Two Lanes: Fast + Slow (Recommended for pulse shows)</option>
          </select>
          <small>
            <span v-if="exportMode === 'single'">
              One large script for all lights. Simple but may be slow with many lights.
            </span>
            <span v-else-if="exportMode === 'two-lane'">
              Three scripts: a fast lane for the Govee LAN strips, a slow lane for LIFX lamps, cloud and relay lights,
              and a coordinator that starts both together. A slow LIFX call can only delay the slow lane, and calls to
              several lights at the same moment are grouped.
              <template v-if="!timelineStore.exportModeChoice && exportMode === 'two-lane'"> Picked automatically for this show.</template>
            </span>
            <span v-else>
              One script per light with parallel coordinator. Better performance and scalability.
            </span>
          </small>
        </div>

        <button @click="generateYaml" class="generate-button" :disabled="!canGenerate">
          📄 Generate YAML
        </button>

        <div class="show-library-actions">
          <button class="secondary" :disabled="!canSaveShow" @click="saveShow">💾 Save Show</button>
          <button class="secondary" :disabled="!canSaveShow" @click="exportShow">📤 Export .lightshow.json</button>
        </div>
        <small class="show-library-note">
          Saves the lights, timeline effects, and cached audio analysis so this show reloads in Step 1 without re-analyzing.
        </small>
        <div v-if="saveStatus" class="deployment-status" :class="saveStatus.kind">{{ saveStatus.message }}</div>

        <div v-if="generatorWarnings.length > 0" class="deployment-status error">
          <div v-for="warning in generatorWarnings" :key="warning">⚠️ {{ warning }}</div>
        </div>

        <div v-if="isConnectedToHA" class="deploy-section">
          <button @click="deployToHomeAssistant" class="deploy-button" :disabled="!canGenerate || deploying || !hasGenerated || outputStale">
            {{ deploying ? '🚀 Deploying...' : '🚀 Deploy to Home Assistant' }}
          </button>
          <small v-if="isConnectedToHA">
            Automatically create scripts and update entity IDs
          </small>
          <div v-if="deploymentStatus" class="deployment-status" :class="{ success: deploymentStatus.includes('✅'), error: deploymentStatus.includes('❌') }">
            {{ deploymentStatus }}
          </div>
        </div>
      </div>

      <div v-if="hasGenerated" class="yaml-output">
        <h3 class="output-title">Generated YAML - Copy Each Section Separately</h3>
        <div v-if="outputStale" class="deployment-status error" data-testid="yaml-stale" role="status">
          ⚠️ The lights, In show switches or effects changed after this YAML was generated, so it no longer matches the show.
          Click Generate YAML again before you copy or deploy it.
        </div>
        
        <div v-if="scriptSize" class="script-info" :class="{ warning: scriptSize > 100000, danger: scriptSize > 250000 }">
          <strong>Script Size:</strong> {{ Math.round(scriptSize / 1024) }} KB ({{ scriptCommandCount }} commands)
          <span v-if="laneCalls" data-testid="lane-calls">
            — fast lane {{ laneCalls.fast }}, slow lane {{ laneCalls.slow }}, coordinator {{ laneCalls.coordinator }}
          </span>
          <span v-if="scriptSize > 250000"> 🚨 Very large script - may be slow in HA UI editor</span>
          <span v-else-if="scriptSize > 100000"> ⚠️ Large script - works fine, but use file editor instead of UI</span>
          <span v-else> ✅ Good size for Home Assistant</span>
        </div>
        
        <!-- SECTION 1: AUTOMATION -->
        <div class="yaml-section">
          <div class="yaml-header">
            <h4>📋 Section 1: Automation</h4>
            <button @click="copyAutomation" class="copy-button">
              {{ copiedAutomation ? '✓ Copied!' : '📋 Copy Automation' }}
            </button>
          </div>
          <p class="section-note">Paste this in: Settings → Automations → Create Automation → Edit in YAML</p>
          <pre class="yaml-code"><code>{{ automationYaml }}</code></pre>
        </div>

        <!-- SECTION 2: SCRIPT (Single Mode) -->
        <div v-if="exportMode === 'single'" class="yaml-section">
          <div class="yaml-header">
            <h4>📋 Section 2: Script</h4>
            <button @click="copyScript" class="copy-button">
              {{ copiedScript ? '✓ Copied!' : '📋 Copy Script' }}
            </button>
          </div>
          <p class="section-note">Paste this in: Settings → Automations → Scripts Tab → Create Script → Edit in YAML</p>
          <p class="section-note warning-note">
            <strong>⚠️ Important:</strong> After creating the script, check its entity_id in Home Assistant. 
            It may be auto-generated (like <code>script.1764544487519</code>). 
            If it doesn't match <code>script.{{ installation.scriptPrefix }}{{ sanitizeScriptName(config.scriptName) }}</code>, 
            update the automation's entity_id to match the actual script entity_id.
          </p>
          <pre class="yaml-code"><code>{{ scriptYaml }}</code></pre>
        </div>

        <!-- SECTION 2: COORDINATOR SCRIPT (Per-Light Mode) -->
        <div v-if="exportMode === 'per-light'" class="yaml-section">
          <div class="yaml-header">
            <h4>📋 Section 2: Coordinator Script</h4>
            <button @click="copyCoordinator" class="copy-button">
              {{ copiedCoordinator ? '✓ Copied!' : '📋 Copy Coordinator' }}
            </button>
          </div>
          <p class="section-note">Paste this in: Settings → Automations → Scripts Tab → Create Script → Edit in YAML</p>
          <p class="section-note warning-note">
            <strong>⚠️ Important:</strong> After creating the coordinator script, check its entity_id in Home Assistant. 
            Update the automation if the entity_id doesn't match <code>script.{{ installation.scriptPrefix }}{{ sanitizeScriptName(config.scriptName) }}_coordinator</code>.
          </p>
          <pre class="yaml-code"><code>{{ coordinatorScript }}</code></pre>
        </div>

        <!-- SECTION 3: LIGHT SCRIPTS (Per-Light Mode) -->
        <div v-if="exportMode === 'per-light' && perLightScripts.length > 0" class="yaml-section">
          <div class="yaml-header">
            <h4>📋 Section 3: Light Scripts ({{ perLightScripts.length }} scripts)</h4>
          </div>

          <p class="section-note">Create one script for each light. Each script should be named: <code>{{ installation.scriptPrefix }}{{ sanitizeScriptName(config.scriptName) }}_[light_name]</code></p>
          <div v-for="(lightScript, index) in perLightScripts" :key="lightScript.lightId" class="light-script-item">
            <div class="yaml-header">
              <h5>Light Script {{ index + 1 }}: {{ lightsStore.getLightById(lightScript.lightId)?.name || lightScript.entityId }}</h5>
              <button @click="copyLightScript(lightScript.lightId)" class="copy-button small">
                {{ copiedLightScripts.has(lightScript.lightId) ? '✓ Copied!' : '📋 Copy' }}
              </button>
            </div>
            <p class="section-note warning-note">
              <strong>⚠️ Important:</strong> After creating this script, check its entity_id in Home Assistant. 
              Update the coordinator script if the entity_id doesn't match <code>script.{{ installation.scriptPrefix }}{{ sanitizeScriptName(config.scriptName) }}_{{ sanitizeScriptName(lightsStore.getLightById(lightScript.lightId)?.name || 'light') }}</code>.
            </p>
            <pre class="yaml-code"><code>{{ lightScript.script }}</code></pre>
          </div>
        </div>

        <!-- SECTIONS 2 and 3: COORDINATOR + LANE SCRIPTS (Two-Lane Mode) -->
        <div v-if="exportMode === 'two-lane' && laneScriptIds" class="yaml-section">
          <div class="yaml-header">
            <h4>📋 Section 2: Coordinator Script</h4>
            <button @click="copyCoordinator" class="copy-button">
              {{ copiedCoordinator ? '✓ Copied!' : '📋 Copy Coordinator' }}
            </button>
          </div>
          <p class="section-note">Paste this in: Settings → Automations → Scripts Tab → Create Script → Edit in YAML</p>
          <p class="section-note warning-note">
            <strong>⚠️ Important:</strong> This script keeps the song script id, so the automation and the player start the show as before.
            After creating it, check its entity_id in Home Assistant; it should be <code>script.{{ laneScriptIds.coordinator }}</code>.
            Create the two lane scripts below first.
          </p>
          <pre class="yaml-code"><code>{{ coordinatorScript }}</code></pre>
        </div>

        <div v-if="exportMode === 'two-lane' && laneScripts.length > 0 && laneScriptIds" class="yaml-section">
          <div class="yaml-header">
            <h4>📋 Section 3: Lane Scripts (2 scripts)</h4>
          </div>
          <p class="section-note">
            Create one script per lane. The ids must be exactly
            <code>{{ laneScriptIds.fast }}</code> and <code>{{ laneScriptIds.slow }}</code>, because the coordinator starts them by id.
          </p>
          <div v-for="lane in laneScripts" :key="lane.lane" class="light-script-item">
            <div class="yaml-header">
              <h5>{{ lane.label }} lane ({{ lane.lightCount }} light{{ lane.lightCount === 1 ? '' : 's' }}, {{ lane.calls }} calls): <code>script.{{ lane.id }}</code></h5>
              <button @click="copyLaneScript(lane.lane)" class="copy-button small">
                {{ copiedLanes.has(lane.lane) ? '✓ Copied!' : '📋 Copy' }}
              </button>
            </div>
            <pre class="yaml-code"><code>{{ lane.script }}</code></pre>
          </div>
        </div>

        <div class="instructions">
          <h4>📋 Easy Setup via Home Assistant UI:</h4>
          
          <div class="method-section">
            <h5>Step 1: Create the Automation</h5>
            <ol>
              <li>Open Home Assistant</li>
              <li>Go to <strong>Settings</strong> → <strong>Automations & Scenes</strong></li>
              <li>Click the <strong>Automations</strong> tab</li>
              <li>Click <strong>+ Create Automation</strong> (bottom right)</li>
              <li>Click <strong>⋮</strong> → <strong>Edit in YAML</strong></li>
              <li>Delete everything in the editor</li>
              <li>Click <strong>"📋 Copy Automation"</strong> button above (Section 1)</li>
              <li>Paste into Home Assistant (Ctrl+V)</li>
              <li>Click <strong>Save</strong></li>
            </ol>
          </div>

          <div v-if="exportMode === 'single'" class="method-section">
            <h5>Step 2: Create the Script</h5>
            <ol>
              <li>Go back to <strong>Automations & Scenes</strong></li>
              <li>Click the <strong>Scripts</strong> tab</li>
              <li>Click <strong>+ Create Script</strong> (bottom right)</li>
              <li>Click <strong>⋮</strong> → <strong>Edit in YAML</strong></li>
              <li>Delete everything in the editor</li>
              <li>Click <strong>"📋 Copy Script"</strong> button above (Section 2)</li>
              <li>Paste into Home Assistant (Ctrl+V)</li>
              <li>Click <strong>Save</strong></li>
            </ol>
          </div>

          <div v-if="exportMode === 'per-light'" class="method-section">
            <h5>Step 2: Create the Coordinator Script</h5>
            <ol>
              <li>Go back to <strong>Automations & Scenes</strong></li>
              <li>Click the <strong>Scripts</strong> tab</li>
              <li>Click <strong>+ Create Script</strong> (bottom right)</li>
              <li>Click <strong>⋮</strong> → <strong>Edit in YAML</strong></li>
              <li>Delete everything in the editor</li>
              <li>Click <strong>"📋 Copy Coordinator"</strong> button above (Section 2)</li>
              <li>Paste into Home Assistant (Ctrl+V)</li>
              <li>Click <strong>Save</strong></li>
            </ol>
          </div>

          <div v-if="exportMode === 'two-lane'" class="method-section">
            <h5>Step 2: Create the Lane Scripts, then the Coordinator</h5>
            <ol>
              <li>Go back to <strong>Automations & Scenes</strong> → <strong>Scripts</strong></li>
              <li>For each lane in Section 3: <strong>+ Create Script</strong> → <strong>⋮</strong> → <strong>Edit in YAML</strong>, paste the lane script, and save</li>
              <li>Check that the ids are <code>script.{{ laneScriptIds?.fast }}</code> and <code>script.{{ laneScriptIds?.slow }}</code></li>
              <li>Create the coordinator (Section 2) the same way; its id is <code>script.{{ laneScriptIds?.coordinator }}</code></li>
            </ol>
          </div>

          <div v-if="exportMode === 'per-light'" class="method-section">
            <h5>Step 3: Create Light Scripts</h5>
            <ol>
              <li>For each light script shown in Section 3 above:</li>
              <li>Click <strong>+ Create Script</strong> in Home Assistant</li>
              <li>Click <strong>⋮</strong> → <strong>Edit in YAML</strong></li>
              <li>Delete everything in the editor</li>
              <li>Click the <strong>"📋 Copy"</strong> button for that light script</li>
              <li>Paste into Home Assistant (Ctrl+V)</li>
              <li>Click <strong>Save</strong></li>
              <li>Repeat for all light scripts</li>
            </ol>
            <p class="tip"><strong>Tip:</strong> Make sure each script name matches exactly what's shown in the script (e.g., <code>{{ installation.scriptPrefix }}carol_of_the_bells_light_h6176</code>)</p>
          </div>
          
          <div class="warning-box">
            <strong>✅ Easy Mode Activated!</strong> Just click the copy buttons for each section - they're already formatted correctly for Home Assistant!
          </div>

          <div class="method-section">
            <h5>Step 3: Create Dashboard Button (Optional)</h5>
            <p>Add a button to your dashboard to start the show:</p>
            <ol>
              <li>Open your Home Assistant <strong>Dashboard</strong></li>
              <li>Click <strong>Edit Dashboard</strong> (top right)</li>
              <li>Click <strong>+ Add Card</strong></li>
              <li>Scroll down and select <strong>Manual</strong> (or search for "button")</li>
              <li>Delete everything and paste this YAML:</li>
            </ol>
            
            <pre class="yaml-code dashboard-button-code"><code>{{ dashboardButtonYaml }}</code></pre>
            
            <button @click="copyDashboardButton" class="copy-button small">
              {{ copiedDashboard ? '✓ Copied!' : '📋 Copy Button YAML' }}
            </button>
            
            <div class="tip">
              <strong>💡 Tip:</strong> Click the button on your dashboard to trigger the light show!
            </div>
            
            <details class="advanced-section">
              <summary><strong>🎵 Advanced: Button That Plays Song + Lights</strong></summary>
              <p>Want one button to play the song AND trigger lights? Create this script first:</p>
              <ol>
                <li>Go to <strong>Settings</strong> → <strong>Automations & Scenes</strong> → <strong>Scripts</strong></li>
                <li>Click <strong>+ Create Script</strong></li>
                <li>Name it: "Play {{ safeYamlText(config.scriptName) }} with Lights"</li>
                <li>Click <strong>⋮</strong> → <strong>Edit in YAML</strong>, delete everything, and paste:</li>
              </ol>
              
              <pre class="yaml-code dashboard-button-code"><code>{{ advancedPlayScriptYaml }}</code></pre>
              
              <p><strong>Replace:</strong></p>
              <ul>
                <li><code>media_player.YOUR_MEDIA_PLAYER</code> → Your actual media player entity</li>
                <li><code>/media/local/your_song.mp3</code> → Path to your song file</li>
              </ul>
              
              <p>Then use this button YAML (change the service to match your script name):</p>
              <pre class="yaml-code dashboard-button-code"><code>{{ advancedPlayButtonYaml }}</code></pre>
            </details>
          </div>

          <div class="method-section">
            <h5>Step 4: Test Your Light Show</h5>
            <p><strong>Option A - Manual Test:</strong></p>
            <ol>
              <li>Go to <strong>Developer Tools</strong> → <strong>Services</strong></li>
              <li>Select service: <code>MQTT: Publish</code></li>
              <li>Set topic: <code>{{ config.mqttTopic }}</code></li>
              <li>Set payload: <code>{{ sanitizeScriptName(config.scriptName) }}</code></li>
              <li>Click <strong>Call Service</strong> - Your lights should start!</li>
            </ol>
            
            <p><strong>Option B - Terminal/Command Line:</strong></p>
            <pre class="command-example"><code>{{ mosquittoCommand }}</code></pre>
          </div>
          
          <div class="tip">
            <strong>💡 Pro Tip:</strong> Create a dashboard button to trigger your show! Add a button card that publishes the MQTT message when clicked.
          </div>

          <div class="tip warning">
            <strong>⚠️ Docker Users:</strong> Make sure MQTT is configured in Home Assistant. If you don't have MQTT set up, go to <strong>Settings</strong> → <strong>Devices & Services</strong> → <strong>Add Integration</strong> → Search for <strong>MQTT</strong>.
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted } from 'vue';
import { useAudioStore } from '../stores/audioStore';
import { useLightsStore } from '../stores/lightsStore';
import { useTimelineStore } from '../stores/timelineStore';
import { yamlGenerator } from '../services/yamlGenerator';
import { countLaneCalls, countServiceCalls, type LaneCallEstimate } from '../services/showCallEstimate';
import type { ShowLane } from '../services/yamlGenerator';
import { homeAssistantService } from '../services/homeAssistantService';
import { showLibraryService, showLibraryState } from '../services/showLibraryService';
import { installation } from '../services/installation';
import { PATTERNS } from '../services/installationSettings';
import type { ExportConfig } from '../types/models';
import { exportSourceSignature, shouldGroupCalls } from '../services/planShow';
import type { ExportMode } from '../stores/timelineStore';

const audioStore = useAudioStore();
const lightsStore = useLightsStore();
const timelineStore = useTimelineStore();

const defaultScriptName = '12 Days Redneck';
const config = ref<ExportConfig>({
  mqttTopic: installation.mqtt.playTopic,
  scriptName: defaultScriptName,
  transitionSpeed: 0.3 // Not used directly - transitions are calculated smartly
});

// Function to clean filename for script name
const cleanFileName = (filename: string): string => {
  // Remove file extension
  let name = filename.replace(/\.[^/.]+$/, '');
  
  // Remove common patterns in parentheses like "(Official Audio)", "(Official Video)", etc.
  name = name.replace(/\s*\([^)]*\)/g, '');
  
  // Remove common prefixes/suffixes
  name = name.replace(/^\d+\s*[-.]\s*/g, ''); // Remove leading numbers with dash/dot
  name = name.replace(/\s*-\s*(Official|Audio|Video|Lyrics|HD|4K|Remastered|Remix).*$/gi, '');
  
  // Remove artist names if they appear at the start (e.g., "Artist - Song Name")
  // Keep everything after the last " - " if it exists
  const lastDash = name.lastIndexOf(' - ');
  if (lastDash > 0 && lastDash < name.length - 3) {
    name = name.substring(lastDash + 3);
  }
  
  // Clean up extra spaces, dashes, and trim
  name = name.replace(/\s+/g, ' ').replace(/^[-.\s]+|[-.\s]+$/g, '').trim();
  
  // Capitalize first letter of each word
  name = name.split(' ').map(word => 
    word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()
  ).join(' ');
  
  return name || 'Light Show'; // Fallback if name becomes empty
};

// Watch for audio file changes and auto-populate script name
watch(() => audioStore.audioFile, (file) => {
  if (file) {
    // Auto-populate script name from filename if it's still the default or empty
    const currentName = config.value.scriptName.trim();
    if (!currentName || currentName === defaultScriptName) {
      config.value.scriptName = cleanFileName(file.name);
    }
  }
}, { immediate: true });

// A loaded saved show or HA script keeps its own name and topic so re-exports overwrite the same scripts.
watch(() => audioStore.analysisLabel, (label) => {
  if (label && audioStore.analysisSource !== 'analyzed') {
    config.value.scriptName = label;
  }
}, { immediate: true });

watch(() => showLibraryState.mqttTopic, (topic) => {
  if (topic) config.value.mqttTopic = topic;
}, { immediate: true });

// The mode lives in the timeline store so the call estimate and the pulse summary follow it. Until the user picks one,
// a show with pulses or a palette-locked planned theme gets two lanes and every other show the single script.
const exportMode = computed<ExportMode>({
  get: () => timelineStore.activeExportMode,
  set: mode => timelineStore.setExportMode(mode)
});
interface LaneScriptView { lane: ShowLane; label: string; id: string; script: string; lightCount: number; calls: number }
const laneScripts = ref<LaneScriptView[]>([]);
const laneScriptIds = ref<{ coordinator: string; fast: string; slow: string } | null>(null);
const laneCalls = ref<LaneCallEstimate | null>(null);
const copiedLanes = ref<Set<ShowLane>>(new Set());
const hasGenerated = ref(false);
// What the lights, In show switches, cues and theme looked like when the YAML was generated: a change afterwards marks it stale.
const generatedSignature = ref('');
const currentExportSignature = () =>
  exportSourceSignature(lightsStore.lights, timelineStore.effects, timelineStore.globalEffects, timelineStore.selectedTheme?.name ?? '');
const outputStale = computed(() => hasGenerated.value && generatedSignature.value !== currentExportSignature());
const automationYaml = ref<string>('');
const scriptYaml = ref<string>('');
const safeYamlText = (value: string): string => value.replace(/[{}\r\n]/g, '').trim();
const dashboardButtonYaml = computed(() => {
  const safeName = safeYamlText(config.value.scriptName);
  const safeTopic = safeYamlText(config.value.mqttTopic);
  const sanitizedName = sanitizeScriptName(safeName);
  return `type: button
name: ${JSON.stringify(`🎅 ${safeName}`)}
icon: mdi:christmas-tree
show_name: true
show_icon: true
tap_action:
  action: call-service
  service: mqtt.publish
  service_data:
    topic: ${JSON.stringify(safeTopic)}
    payload: ${JSON.stringify(sanitizedName)}
icon_height: 60px`;
});
const advancedPlayScriptYaml = computed(() => {
  const safeTopic = safeYamlText(config.value.mqttTopic);
  const sanitizedName = sanitizeScriptName(safeYamlText(config.value.scriptName));
  return `sequence:
  # Play the song
  - service: media_player.play_media
    target:
      entity_id: media_player.YOUR_MEDIA_PLAYER
    data:
      media_content_id: "/media/local/your_song.mp3"
      media_content_type: "music"

  # Wait for playback to start
  - delay:
      milliseconds: 500

  # Trigger the light show
  - service: mqtt.publish
    data:
      topic: ${JSON.stringify(safeTopic)}
      payload: ${JSON.stringify(sanitizedName)}`;
});
const advancedPlayButtonYaml = computed(() => {
  const safeName = safeYamlText(config.value.scriptName);
  const sanitizedName = sanitizeScriptName(safeName);
  return `type: button
name: ${JSON.stringify(`🎅 Play ${safeName}`)}
icon: mdi:music-note
tap_action:
  action: call-service
  service: script.play_${sanitizedName}_with_lights`;
});
const copiedAutomation = ref(false);
const copiedScript = ref(false);
const copiedDashboard = ref(false);
const scriptSize = ref<number>(0);
const scriptCommandCount = ref<number>(0);
const perLightScripts = ref<Array<{ lightId: string; entityId: string; script: string }>>([]);
const coordinatorScript = ref<string>('');
const copiedCoordinator = ref(false);
const copiedLightScripts = ref<Set<string>>(new Set());
const isConnectedToHA = ref(false);
const deploying = ref(false);
const deploymentStatus = ref<string>('');
const generatorWarnings = ref<string[]>([]);
const saveStatus = ref<{ kind: 'success' | 'error'; message: string } | null>(null);
const canSaveShow = computed(() => audioStore.hasAnalysis);

const canGenerate = computed(() => {
  return (
    config.value.scriptName.trim() !== '' &&
    config.value.mqttTopic.trim() !== '' &&
    lightsStore.lights.length > 0 &&
    timelineStore.effects.length > 0
  );
});

// Single-quote a shell argument so a topic or payload typed in the form cannot add shell syntax.
const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

// The topic is shown in a copyable shell command, so only a plain MQTT topic is rendered into it.
const mosquittoCommand = computed(() => {
  const topic = config.value.mqttTopic;
  if (!PATTERNS.playTopic.test(topic)) {
    return '# Enter an MQTT topic using only letters, numbers, _, - and / to see the command.';
  }
  const payload = sanitizeScriptName(config.value.scriptName);
  if (!PATTERNS.songId.test(payload)) {
    return '# Enter a script name that gives a payload of letters, numbers and _ (up to 64 characters) to see the command.';
  }
  return `mosquitto_pub -t ${shellQuote(topic)} -m ${shellQuote(payload)}`;
});
const sanitizeScriptName = (name: string): string => {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
};

/**
 * The export settings plus call grouping, decided by the same shouldGroupCalls the call estimate in the timeline uses,
 * so the count shown there equals the script exported here. Per-light scripts hold one light each and ignore it.
 */
const exportConfig = () => ({
  ...config.value,
  groupCalls: shouldGroupCalls({ theme: timelineStore.selectedTheme, effects: timelineStore.showEffects })
});

const generateYaml = () => {
  if (!canGenerate.value) return;
  const warnings = new Set<string>();
  const collectWarnings = () => yamlGenerator.getWarnings().forEach(w => warnings.add(w));

  if (exportMode.value === 'per-light') {
    // Generate per-light scripts
    const result = yamlGenerator.generatePerLightScripts(
      lightsStore.lights,
      timelineStore.effects,
      exportConfig(),
      audioStore.duration,
      timelineStore.globalEffects,
      lightsStore.canvasSize
    );

    collectWarnings();
    automationYaml.value = result.automation;
    coordinatorScript.value = result.coordinatorScript;
    perLightScripts.value = result.lightScripts;

    // Calculate total size
    const totalSize = result.coordinatorScript.length + 
      result.lightScripts.reduce((sum, ls) => sum + ls.script.length, 0);
    scriptSize.value = totalSize;
    scriptCommandCount.value = result.lightScripts.length + 1; // coordinator + light scripts

    scriptYaml.value = ''; // Not used in per-light mode
    laneScripts.value = [];
    laneScriptIds.value = null;
    laneCalls.value = null;
  } else if (exportMode.value === 'two-lane') {
    // Fast lane, slow lane and a coordinator that keeps the song script id (always call-grouped)
    const result = yamlGenerator.generateTwoLaneScripts(
      lightsStore.lights,
      timelineStore.effects,
      config.value,
      audioStore.duration,
      timelineStore.globalEffects,
      lightsStore.canvasSize
    );
    collectWarnings();
    const calls = countLaneCalls(result);
    automationYaml.value = result.automation;
    coordinatorScript.value = result.coordinatorScript;
    laneScripts.value = [
      { lane: 'fast', label: 'Fast', id: result.scriptIds.fast, script: result.fastScript, lightCount: result.lanes.fast.length, calls: calls.fast },
      { lane: 'slow', label: 'Slow', id: result.scriptIds.slow, script: result.slowScript, lightCount: result.lanes.slow.length, calls: calls.slow }
    ];
    laneScriptIds.value = result.scriptIds;
    laneCalls.value = calls;
    scriptSize.value = [result.coordinatorScript, result.fastScript, result.slowScript]
      .reduce((sum, script) => sum + new Blob([script]).size, 0);
    scriptCommandCount.value = calls.total;
    scriptYaml.value = '';
    perLightScripts.value = [];
  } else {
    // Generate single script (original behavior)
    automationYaml.value = yamlGenerator.generateAutomationOnly(
      config.value.scriptName,
      config.value.mqttTopic
    );

    scriptYaml.value = yamlGenerator.generateScriptOnly(
      lightsStore.lights,
      timelineStore.effects,
      exportConfig(),
      audioStore.duration,
      timelineStore.globalEffects,
      lightsStore.canvasSize
    );
    collectWarnings();

    // Calculate script size
    scriptSize.value = new Blob([scriptYaml.value]).size;
    scriptCommandCount.value = countServiceCalls(scriptYaml.value);

    coordinatorScript.value = '';
    perLightScripts.value = [];
    laneScripts.value = [];
    laneScriptIds.value = null;
    laneCalls.value = null;
  }

  generatorWarnings.value = [...warnings];
  hasGenerated.value = true;
  generatedSignature.value = currentExportSignature();

  copiedAutomation.value = false;
  copiedScript.value = false;
  copiedDashboard.value = false;
  copiedCoordinator.value = false;
  copiedLightScripts.value.clear();
  copiedLanes.value.clear();
};

// Clear stale generated output whenever the user switches export modes.
watch(exportMode, () => {
  hasGenerated.value = false;
  automationYaml.value = '';
  scriptYaml.value = '';
  coordinatorScript.value = '';
  perLightScripts.value = [];
  laneScripts.value = [];
  laneScriptIds.value = null;
  laneCalls.value = null;
  scriptSize.value = 0;
  scriptCommandCount.value = 0;
  generatorWarnings.value = [];
});

const copyLaneScript = async (lane: ShowLane) => {
  try {
    const view = laneScripts.value.find(item => item.lane === lane);
    if (view) {
      await navigator.clipboard.writeText(view.script);
      copiedLanes.value.add(lane);
      setTimeout(() => {
        copiedLanes.value.delete(lane);
      }, 2000);
    }
  } catch (err) {
    console.error('Failed to copy lane script to clipboard:', err);
  }
};

const copyAutomation = async () => {
  try {
    await navigator.clipboard.writeText(automationYaml.value);
    copiedAutomation.value = true;
    setTimeout(() => {
      copiedAutomation.value = false;
    }, 2000);
  } catch (err) {
    console.error('Failed to copy automation to clipboard:', err);
  }
};

const copyScript = async () => {
  try {
    await navigator.clipboard.writeText(scriptYaml.value);
    copiedScript.value = true;
    setTimeout(() => {
      copiedScript.value = false;
    }, 2000);
  } catch (err) {
    console.error('Failed to copy script to clipboard:', err);
  }
};

const copyCoordinator = async () => {
  try {
    await navigator.clipboard.writeText(coordinatorScript.value);
    copiedCoordinator.value = true;
    setTimeout(() => {
      copiedCoordinator.value = false;
    }, 2000);
  } catch (err) {
    console.error('Failed to copy coordinator script to clipboard:', err);
  }
};

const copyLightScript = async (lightId: string) => {
  try {
    const lightScript = perLightScripts.value.find(ls => ls.lightId === lightId);
    if (lightScript) {
      await navigator.clipboard.writeText(lightScript.script);
      copiedLightScripts.value.add(lightId);
      setTimeout(() => {
        copiedLightScripts.value.delete(lightId);
      }, 2000);
    }
  } catch (err) {
    console.error('Failed to copy light script to clipboard:', err);
  }
};

onMounted(() => {
  // Check if Home Assistant is configured
  const haConfig = homeAssistantService.loadConfigFromStorage();
  if (haConfig && haConfig.url && haConfig.token) {
    homeAssistantService.initialize(haConfig);
    isConnectedToHA.value = true;
  }
});

const deployToHomeAssistant = async () => {
  if (!isConnectedToHA.value) {
    alert('Please configure Home Assistant connection in Script Manager first!');
    return;
  }

  deploying.value = true;
  deploymentStatus.value = 'Starting deployment...';

  try {
    if (exportMode.value === 'single') {
      await deploySingleScript();
    } else if (exportMode.value === 'two-lane') {
      await deployTwoLaneScripts();
    } else {
      await deployPerLightScripts();
    }
    
    deploymentStatus.value = '✅ Scripts found in Home Assistant. The automation was NOT changed in Home Assistant.';
    alert('Scripts were found in Home Assistant. The designer does not change automations.\n\n' +
          'Copy the automation YAML from this page and paste it into Home Assistant yourself, then check that it calls the new coordinator script.');
  } catch (error: any) {
    deploymentStatus.value = `❌ Error: ${error.message}`;
    alert(`Deployment failed: ${error.message}\n\nYou can still copy and paste the YAML manually.`);
  } finally {
    deploying.value = false;
  }
};

const deploySingleScript = async () => {
  deploymentStatus.value = 'Creating script in Home Assistant...';
  
  // For single script mode, we'll guide the user to create it manually
  // then find the entity_id and update the automation
  const scriptName = sanitizeScriptName(config.value.scriptName);
  const expectedAlias = `${config.value.scriptName} Light Show`;
  
  // Wait a bit for user to create the script
  const userCreated = confirm(
    'Please create the script in Home Assistant first:\n\n' +
    '1. Go to Settings → Automations & Scenes → Scripts\n' +
    '2. Click + Create Script\n' +
    '3. Click ⋮ → Edit in YAML\n' +
    '4. Paste the script YAML and save\n\n' +
    'Click OK when done, and we will find the script and update the automation.'
  );

  if (!userCreated) {
    throw new Error('Deployment cancelled');
  }

  deploymentStatus.value = 'Finding script entity_id...';
  
  // Wait a moment for HA to process
  await new Promise(resolve => setTimeout(resolve, 2000));
  
  // Find the script
  const script = await homeAssistantService.findScriptByName(expectedAlias, `${installation.scriptPrefix}${scriptName}`);
  
  if (!script) {
    throw new Error(`Could not find script "${expectedAlias}". Please make sure it was created and try again.`);
  }

  deploymentStatus.value = `Found script: ${script.entity_id}. Updating automation...`;
  
  // Update automation with correct entity_id
  const updatedAutomation = await homeAssistantService.updateAutomation(automationYaml.value, script.entity_id);
  automationYaml.value = updatedAutomation;
  
  deploymentStatus.value = `✅ Script found: ${script.entity_id}. The automation text on this page was updated; Home Assistant was not changed.`;
};

// Same manual flow as the other modes: the user pastes each script into Home Assistant, the designer only looks them up.
// The lane scripts are created first so the coordinator never starts a script that does not exist yet.
const deployTwoLaneScripts = async () => {
  const ids = laneScriptIds.value;
  if (!ids) throw new Error('Generate the YAML first');

  const steps = [
    ...laneScripts.value.map(lane => ({ title: `${lane.label} lane script`, alias: `${config.value.scriptName} Light Show (${lane.label} lane)`, id: lane.id })),
    { title: 'coordinator script', alias: `${config.value.scriptName} Light Show`, id: ids.coordinator }
  ];

  let coordinatorEntityId: string | null = null;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    deploymentStatus.value = `Creating ${step.title} (${i + 1}/${steps.length})...`;
    const created = confirm(
      `Please create the ${step.title} (${i + 1}/${steps.length}):\n\n` +
      '1. Go to Settings → Automations & Scenes → Scripts\n' +
      '2. Click + Create Script\n' +
      '3. Click ⋮ → Edit in YAML\n' +
      `4. Paste the ${step.title} YAML and save\n\n` +
      `Its id must be script.${step.id}\n\nClick OK when done.`
    );
    if (!created) throw new Error('Deployment cancelled');

    await new Promise(resolve => setTimeout(resolve, 2000));
    const found = await homeAssistantService.findScriptByName(step.alias, step.id);
    if (!found) {
      throw new Error(`Could not find the ${step.title} ("${step.alias}"). Create it with the id script.${step.id} and try again.`);
    }
    if (found.entity_id !== `script.${step.id}`) {
      throw new Error(`The ${step.title} was created as ${found.entity_id}, but the coordinator starts script.${step.id}. Rename it and try again.`);
    }
    if (step.id === ids.coordinator) coordinatorEntityId = found.entity_id;
    deploymentStatus.value = `✅ Found: ${found.entity_id}`;
  }

  if (coordinatorEntityId) {
    automationYaml.value = await homeAssistantService.updateAutomation(automationYaml.value, coordinatorEntityId);
    deploymentStatus.value = `✅ Coordinator found: ${coordinatorEntityId}. The automation text on this page was updated; Home Assistant was not changed.`;
  }
};

const deployPerLightScripts = async () => {
  const scriptName = sanitizeScriptName(config.value.scriptName);
  const createdScriptIds: Map<string, string> = new Map();
  
  // Step 1: Create all light scripts
  deploymentStatus.value = `Creating ${perLightScripts.value.length} light scripts...`;
  
  for (let i = 0; i < perLightScripts.value.length; i++) {
    const lightScript = perLightScripts.value[i];
    const light = lightsStore.lights.find(l => l.id === lightScript.lightId);
    if (!light) continue;

    const expectedAlias = `${config.value.scriptName} - ${light.name}`;
    const expectedId = `${installation.scriptPrefix}${scriptName}_${sanitizeScriptName(light.name)}`;
    
    deploymentStatus.value = `Creating light script ${i + 1}/${perLightScripts.value.length}: ${light.name}...`;
    
    const userCreated = confirm(
      `Please create light script ${i + 1}/${perLightScripts.value.length}:\n\n` +
      `Light: ${light.name}\n` +
      `1. Go to Settings → Automations & Scenes → Scripts\n` +
      `2. Click + Create Script\n` +
      `3. Click ⋮ → Edit in YAML\n` +
      `4. Paste the script YAML for "${light.name}" and save\n\n` +
      `Click OK when done.`
    );

    if (!userCreated) {
      throw new Error('Deployment cancelled');
    }

    // Wait for HA to process
    await new Promise(resolve => setTimeout(resolve, 2000));
    
    // Find the script
    const script = await homeAssistantService.findScriptByName(expectedAlias, expectedId);
    
    if (script) {
      createdScriptIds.set(lightScript.lightId, script.entity_id);
      deploymentStatus.value = `✅ Found: ${script.entity_id}`;
    } else {
      deploymentStatus.value = `⚠️ Could not find script for ${light.name}. Continuing...`;
    }
  }

  // Step 2: Create coordinator script
  deploymentStatus.value = 'Creating coordinator script...';
  
  // Update coordinator script with actual entity_ids
  let updatedCoordinator = coordinatorScript.value;
  for (const [lightId, entityId] of createdScriptIds.entries()) {
    const light = lightsStore.lights.find(l => l.id === lightId);
    if (!light) continue;
    const expectedId = `script.${installation.scriptPrefix}${scriptName}_${sanitizeScriptName(light.name)}`;
    updatedCoordinator = updatedCoordinator.replace(
      new RegExp(expectedId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'),
      entityId
    );
  }
  coordinatorScript.value = updatedCoordinator;

  const coordinatorCreated = confirm(
    'Now create the coordinator script:\n\n' +
    '1. Go to Settings → Automations & Scenes → Scripts\n' +
    '2. Click + Create Script\n' +
    '3. Click ⋮ → Edit in YAML\n' +
    '4. Paste the coordinator script YAML (it has been updated with correct entity_ids) and save\n\n' +
    'Click OK when done.'
  );

  if (!coordinatorCreated) {
    throw new Error('Deployment cancelled');
  }

  await new Promise(resolve => setTimeout(resolve, 2000));
  
  const coordinatorScriptObj = await homeAssistantService.findScriptByName(
    `${config.value.scriptName} Light Show (Coordinator)`,
    `${installation.scriptPrefix}${scriptName}_coordinator`
  );

  if (coordinatorScriptObj) {
    // Update automation with coordinator entity_id
    const updatedAutomation = await homeAssistantService.updateAutomation(
      automationYaml.value,
      coordinatorScriptObj.entity_id
    );
    automationYaml.value = updatedAutomation;
    deploymentStatus.value = `✅ Coordinator found: ${coordinatorScriptObj.entity_id}. The automation text on this page was updated; Home Assistant was not changed.`;
  } else {
    deploymentStatus.value = '⚠️ Could not find coordinator script. Please update automation manually.';
  }
};

const copyDashboardButton = async () => {
  try {
    await navigator.clipboard.writeText(dashboardButtonYaml.value);
    copiedDashboard.value = true;
    setTimeout(() => {
      copiedDashboard.value = false;
    }, 2000);
  } catch (err) {
    console.error('Failed to copy dashboard button to clipboard:', err);
  }
};

const saveShow = async () => {
  saveStatus.value = null;
  try {
    const show = await showLibraryService.saveCurrentShow(config.value.scriptName, config.value.mqttTopic);
    saveStatus.value = { kind: 'success', message: `Saved "${show.name}" to this browser's show library.` };
  } catch (error: any) {
    saveStatus.value = { kind: 'error', message: error?.message || 'Could not save the show.' };
  }
};

const exportShow = () => {
  saveStatus.value = null;
  try {
    showLibraryService.exportShowFile(showLibraryService.buildCurrentShow(config.value.scriptName, config.value.mqttTopic));
  } catch (error: any) {
    saveStatus.value = { kind: 'error', message: error?.message || 'Could not export the show.' };
  }
};
</script>

<style scoped>
.yaml-exporter-container {
  max-width: 1000px;
  margin: 0 auto;
}

h2 {
  margin-bottom: 12px;
  font-size: 24px;
}

.description {
  color: #a0a0a0;
  margin-bottom: 24px;
  line-height: 1.6;
}

.export-config {
  background: rgba(255, 255, 255, 0.03);
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 8px;
  padding: 24px;
  margin-bottom: 24px;
}

.export-mode-select {
  width: 100%;
  padding: 8px 12px;
  border: 1px solid rgba(255, 255, 255, 0.2);
  border-radius: 4px;
  font-size: 14px;
  background: rgba(0, 0, 0, 0.3);
  color: #e8e8e8;
  margin-top: 4px;
}

.light-script-item {
  margin-bottom: 24px;
  padding: 16px;
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 6px;
  background: rgba(0, 0, 0, 0.2);
}

.light-script-item h5 {
  margin: 0 0 8px 0;
  color: #667eea;
  font-size: 14px;
}

.form-group small {
  display: block;
  color: #a0a0a0;
  font-size: 12px;
  margin-top: 6px;
}

.generate-button {
  width: 100%;
  padding: 16px;
  font-size: 16px;
  margin-top: 8px;
}

.deploy-section {
  margin-top: 16px;
  padding-top: 16px;
  border-top: 1px solid rgba(255, 255, 255, 0.1);
}

.deploy-button {
  width: 100%;
  padding: 12px 24px;
  background: linear-gradient(135deg, #2ecc71 0%, #27ae60 100%);
  color: white;
  border: none;
  border-radius: 6px;
  font-size: 16px;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.3s ease;
}

.deploy-button:hover:not(:disabled) {
  transform: translateY(-2px);
  box-shadow: 0 4px 12px rgba(46, 204, 113, 0.4);
}

.deploy-button:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.deployment-status {
  margin-top: 12px;
  padding: 12px;
  border-radius: 4px;
  font-size: 14px;
  line-height: 1.5;
}

.deployment-status.success {
  background: rgba(46, 204, 113, 0.1);
  border: 1px solid rgba(46, 204, 113, 0.3);
  color: #2ecc71;
}

.deployment-status.error {
  background: rgba(231, 76, 60, 0.1);
  border: 1px solid rgba(231, 76, 60, 0.3);
  color: #e74c3c;
}

.yaml-output {
  background: rgba(0, 0, 0, 0.3);
  border-radius: 8px;
  padding: 24px;
}

.output-title {
  font-size: 20px;
  margin-bottom: 24px;
  text-align: center;
  color: #e8e8e8;
}

.yaml-section {
  background: rgba(255, 255, 255, 0.03);
  border: 1px solid rgba(102, 126, 234, 0.3);
  border-radius: 8px;
  padding: 20px;
  margin-bottom: 24px;
}

.yaml-section:last-of-type {
  margin-bottom: 0;
}

.yaml-output,
.yaml-section {
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
}

.yaml-header {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  min-width: 0;
  margin-bottom: 12px;
}

/* long script ids and entity names wrap instead of widening the page */
.yaml-section h4,
.yaml-section h5,
.yaml-section p,
.yaml-section li,
.yaml-section code {
  min-width: 0;
  overflow-wrap: anywhere;
}

.yaml-header h4 {
  font-size: 18px;
  margin: 0;
  color: #667eea;
}

.section-note {
  font-size: 12px;
  color: #a0a0a0;
  margin-bottom: 12px;
  font-style: italic;
}

.warning-note {
  background: rgba(255, 193, 7, 0.1);
  border-left: 3px solid #ffc107;
  padding: 8px 12px;
  border-radius: 4px;
  color: #ffc107;
  font-style: normal;
  margin-bottom: 12px;
}

.copy-button {
  padding: 8px 16px;
  font-size: 14px;
  white-space: nowrap;
}

.copy-button.small {
  padding: 6px 12px;
  font-size: 12px;
  margin-top: 8px;
}

.dashboard-button-code {
  max-height: 250px;
  font-size: 11px;
}

.advanced-section {
  background: rgba(102, 126, 234, 0.1);
  border: 1px solid rgba(102, 126, 234, 0.3);
  border-radius: 8px;
  padding: 16px;
  margin-top: 16px;
}

.advanced-section summary {
  cursor: pointer;
  font-size: 14px;
  color: #667eea;
  margin-bottom: 12px;
  user-select: none;
}

.advanced-section summary:hover {
  color: #764ba2;
}

.advanced-section[open] summary {
  margin-bottom: 16px;
}

.advanced-section ul {
  margin: 8px 0;
  padding-left: 24px;
}

.advanced-section li {
  margin: 4px 0;
  font-size: 13px;
}

.advanced-section code {
  background: rgba(0, 0, 0, 0.3);
  padding: 2px 6px;
  border-radius: 3px;
  font-family: 'Courier New', monospace;
  font-size: 12px;
}

.yaml-code {
  max-width: 100%;
  box-sizing: border-box;
  background: rgba(0, 0, 0, 0.5);
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 6px;
  padding: 16px;
  overflow-x: auto;
  max-height: 300px;
  overflow-y: auto;
  font-family: 'Courier New', monospace;
  font-size: 12px;
  line-height: 1.5;
  color: #e8e8e8;
}

.yaml-code code {
  overflow-wrap: normal;
  color: inherit;
  background: none;
  padding: 0;
}

.instructions {
  background: rgba(102, 126, 234, 0.05);
  border: 1px solid rgba(102, 126, 234, 0.2);
  border-radius: 6px;
  padding: 20px;
}

.instructions h4 {
  margin-bottom: 12px;
  color: #667eea;
  font-size: 16px;
}

.instructions ol {
  margin-left: 20px;
  margin-bottom: 16px;
}

.instructions li {
  margin-bottom: 8px;
  color: #e8e8e8;
  line-height: 1.6;
}

.instructions code {
  overflow-wrap: anywhere; /* a long script id must wrap, not widen the page on a phone */
  background: rgba(0, 0, 0, 0.3);
  padding: 2px 6px;
  border-radius: 3px;
  font-family: 'Courier New', monospace;
  font-size: 12px;
  color: #f093fb;
}

.command-example {
  background: rgba(0, 0, 0, 0.5);
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 4px;
  padding: 12px;
  font-family: 'Courier New', monospace;
  font-size: 12px;
  color: #2ecc71;
  overflow-x: auto;
  margin-bottom: 16px;
}

.method-section {
  margin-bottom: 24px;
  padding: 16px;
  background: rgba(0, 0, 0, 0.2);
  border-radius: 6px;
}

.method-section h5 {
  color: #667eea;
  font-size: 16px;
  margin-bottom: 12px;
  font-weight: 600;
}

.method-section p {
  margin: 12px 0 8px 0;
  color: #e8e8e8;
  font-weight: 500;
}

.method-section ol {
  margin-left: 20px;
}

.method-section li {
  margin-bottom: 8px;
  line-height: 1.6;
}

.tip {
  background: rgba(46, 204, 113, 0.1);
  border-left: 3px solid #2ecc71;
  padding: 12px 16px;
  border-radius: 4px;
  color: #e8e8e8;
  margin-top: 16px;
}

.tip strong {
  color: #2ecc71;
}

.tip.warning {
  background: rgba(255, 165, 0, 0.1);
  border-left: 3px solid #ffa500;
}

.tip.warning strong {
  color: #ffa500;
}

.warning-box {
  background: rgba(231, 76, 60, 0.15);
  border: 2px solid #e74c3c;
  border-radius: 8px;
  padding: 16px;
  margin: 16px 0;
  color: #e8e8e8;
  font-size: 14px;
}

.warning-box strong {
  color: #e74c3c;
  font-size: 16px;
}

.script-info {
  background: rgba(52, 152, 219, 0.15);
  border: 2px solid #3498db;
  border-radius: 8px;
  padding: 12px 16px;
  margin-bottom: 16px;
  color: #e8e8e8;
  font-size: 14px;
  text-align: center;
}

.script-info.warning {
  background: rgba(243, 156, 18, 0.15);
  border-color: #f39c12;
}

.script-info.danger {
  background: rgba(231, 76, 60, 0.15);
  border-color: #e74c3c;
}

.script-info strong {
  color: #3498db;
}

.script-info.warning strong {
  color: #f39c12;
}

.script-info.danger strong {
  color: #e74c3c;
}

.show-library-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 12px;
}

.show-library-actions button {
  flex: 1 1 180px;
}

.show-library-note {
  display: block;
  color: #a0a0a0;
  font-size: 12px;
  margin-top: 6px;
}
</style>

