<template>
  <section class="card assistant" aria-label="Ollama show assistant">
    <h3>Shape your show with Ollama</h3>
    <p>Describe the look you want. Review the suggestion, apply its settings, then generate a preview.</p>
    <label for="show-assistant-prompt">What would you like to change?</label>
    <textarea id="show-assistant-prompt" v-model="prompt" maxlength="1000" rows="3" placeholder="A calmer winter look with a little more movement" />
    <button :disabled="busy || !prompt.trim() || !audio.analysisResult" @click="suggest">{{ busy ? 'Thinking…' : 'Suggest settings' }}</button>
    <p v-if="error" role="status">{{ error }}</p>
    <div v-if="proposal" aria-live="polite">
      <p>{{ proposal.proposal.themeName }} · {{ proposal.proposal.density }} · Variation {{ proposal.proposal.variation }}</p>
      <p>{{ proposal.explanation }}</p>
      <button @click="apply">Apply settings</button>
    </div>
  </section>
</template>
<script setup lang="ts">
import { ref, computed, watch, onUnmounted } from 'vue';
import { useAudioStore } from '../stores/audioStore';
import { useLightsStore } from '../stores/lightsStore';
import { useTimelineStore } from '../stores/timelineStore';
import { COLOR_THEMES } from '../types/models';
import { requestShowSuggestion, showContentSignature, type ShowSuggestion } from '../services/showAssistant';
const audio = useAudioStore(), lights = useLightsStore(), timeline = useTimelineStore();
const prompt = ref(''), busy = ref(false), error = ref('');
const proposal = ref<ShowSuggestion | null>(null);
let controller: AbortController | null = null;
const signature = computed(() => showContentSignature(audio.analysisResult, audio.audioUrl, lights.lights, timeline.$state));
watch(signature, () => { proposal.value = null; controller?.abort(); }, { flush: 'sync' });
watch(prompt, () => { proposal.value = null; controller?.abort(); });
onUnmounted(() => controller?.abort());
async function suggest() {
  if (busy.value || !audio.analysisResult || !prompt.value.trim()) return;
  busy.value = true; error.value = ''; proposal.value = null;
  const original = signature.value;
  controller = new AbortController();
  try {
    const result = await requestShowSuggestion(prompt.value.trim(), {
      duration: audio.analysisResult.duration, bpm: audio.analysisResult.bpm,
      sectionCount: audio.analysisResult.sections?.length ?? 0,
      lightCount: lights.lights.filter(l => l.inShow !== false).length,
      current: { themeName: timeline.selectedTheme?.name ?? 'Advent', density: timeline.density, variation: timeline.variation },
    }, controller.signal);
    if (original === signature.value && !controller.signal.aborted) proposal.value = result;
  } catch { error.value = controller.signal.aborted ? 'Show changed. Request a fresh suggestion.' : 'Ollama is unavailable or could not suggest valid settings. Check your preferred AI Task in Home Assistant.'; }
  finally { busy.value = false; }
}
function apply() {
  const p = proposal.value?.proposal;
  if (!p) return;
  proposal.value = null;
  timeline.setTheme(COLOR_THEMES.find(t => t.name === p.themeName)!);
  timeline.density = p.density;
  timeline.variation = p.variation;
  error.value = 'Settings applied. Generate again to preview the changes.';
}
</script>
<style scoped>
.assistant { margin-bottom: 16px; }
textarea { display: block; width: 100%; box-sizing: border-box; margin: 8px 0; }
p { overflow-wrap: anywhere; }
</style>
