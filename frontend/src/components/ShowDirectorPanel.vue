<template>
  <section class="director-card" data-testid="director-panel" aria-labelledby="director-title">
    <div class="director-head">
      <h3 id="director-title" class="director-title">Make my show</h3>
      <span v-if="timelineStore.isDirectorCustomised" class="director-badge" data-testid="director-customised-badge" :title="customisedTitle">Customised</span>
    </div>
    <p class="director-lead">
      Pick a feel and the Director chooses the colours, the lead effect and how busy the lights are for this song and your lights. It works out the show on this
      computer; nothing is sent to any service.
    </p>

    <div class="director-intents" role="group" aria-label="How should the show feel?">
      <button
        v-for="intent in DIRECTOR_INTENTS"
        :key="intent"
        type="button"
        class="director-intent"
        :class="{ active: timelineStore.directorIntent === intent }"
        :aria-pressed="timelineStore.directorIntent === intent"
        :disabled="running"
        :data-testid="`director-intent-${intent}`"
        @click="chooseIntent(intent)"
      >
        {{ DIRECTOR_INTENT_LABELS[intent] }}
      </button>
    </div>
    <p class="director-intent-hint">{{ INTENT_HINTS[timelineStore.directorIntent] }}</p>

    <div class="director-actions">
      <button type="button" class="director-make" :disabled="!canRun || running" data-testid="director-make-show" @click="makeShow()">
        {{ choice ? 'Make it again' : 'Make my show' }}
      </button>
      <button
        v-if="choice"
        type="button"
        class="director-another secondary"
        :disabled="!canRun || running || choice.candidateCount < 2"
        data-testid="director-try-another"
        @click="tryAnother"
      >
        Try another <span class="director-pick-count">Pick {{ choice.rankIndex + 1 }} of {{ choice.candidateCount }}</span>
      </button>
    </div>

    <p v-if="!canRun && disabledReason" class="director-note" data-testid="director-disabled-reason">{{ disabledReason }}</p>
    <p v-if="running" class="director-progress" data-testid="director-progress" role="status">
      Making your show… ({{ progress.done }}/{{ progress.total || '?' }})
    </p>
    <p v-if="errorText" class="director-error" data-testid="director-error" role="alert">{{ errorText }}</p>

    <div v-if="choice" class="director-explanation" data-testid="director-explanation" :class="{ updating: running }">
      <p class="director-headline">{{ choice.explanation.headline }}</p>
      <p>{{ choice.explanation.songRead }}</p>
      <p>{{ choice.explanation.rigRead }}</p>
      <p>{{ choice.explanation.choiceSummary }}</p>
      <p
        v-if="choice.explanation.showPlanSummary"
        class="director-show-plan"
        data-testid="director-show-plan"
      >{{ choice.explanation.showPlanSummary }}</p>
      <p v-if="choice.explanation.watchout" class="director-watchout">{{ choice.explanation.watchout }}</p>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useTimelineStore } from '../stores/timelineStore';
import { useLightsStore } from '../stores/lightsStore';
import { useAudioStore } from '../stores/audioStore';
import { showLights } from '../services/lightsInShow';
import {
  DIRECTOR_INTENTS,
  DIRECTOR_INTENT_LABELS,
  evaluateDirectorPoolAsync,
  nextDirectorRank,
  pickFromPool,
  type DirectorIntent
} from '../services/showDirector';

const timelineStore = useTimelineStore();
const lightsStore = useLightsStore();
const audioStore = useAudioStore();

const INTENT_HINTS: Record<DirectorIntent, string> = {
  calmer: 'Calmer: more rests and fewer changes.',
  balanced: 'Balanced: calm in the quiet parts, lively in the loud ones.',
  wild: 'Wild: busier and brighter.'
};

const running = ref(false);
const progress = ref({ done: 0, total: 0 });
const errorText = ref('');
// a newer run, a new song or leaving the page cancels the run in flight (it returns null and caches nothing)
let runToken = 0;

const choice = computed(() => timelineStore.directorChoice);
const canRun = computed(() => audioStore.hasAnalysis && showLights(lightsStore.lights).length > 0);
const disabledReason = computed(() => {
  if (!audioStore.hasAnalysis) return 'Analyze a song first (Step 1).';
  if (showLights(lightsStore.lights).length === 0) return 'Put at least one light in the show first (Step 2).';
  return '';
});
const customisedTitle = computed(() => {
  const changed = timelineStore.directorChangedList;
  return changed.length > 0 ? `Changed since the Director's pick: ${changed.join('; ')}` : 'You changed this show after the Director picked it.';
});

/** Replacing the show also replaces the user's own changes to it: ask first, as Regenerate does. */
const confirmReplace = (label: string): boolean => {
  if (!timelineStore.hasHandEdits && !timelineStore.isDirectorCustomised) return true;
  return confirm(`You have changed this show since it was generated. ${label} will replace those changes. Continue?`);
};

const run = async (intent: DirectorIntent, rank: number | 'next', label: string) => {
  errorText.value = '';
  if (!canRun.value || running.value) return;
  if (!confirmReplace(label)) return;
  const token = ++runToken;
  running.value = true;
  progress.value = { done: 0, total: 0 };
  try {
    const pool = await evaluateDirectorPoolAsync(
      {
        analysis: audioStore.analysisResult!,
        sections: timelineStore.getShowSections(audioStore.duration, audioStore.timeline),
        lights: lightsStore.lights,
        sceneAllowlists: timelineStore.sceneAllowlists
      },
      {
        onProgress: (done, total) => {
          if (token === runToken) progress.value = { done, total };
        },
        isCancelled: () => token !== runToken
      }
    );
    if (!pool || token !== runToken) return;
    const current = timelineStore.directorChoice;
    const wanted = rank === 'next' ? nextDirectorRank(current?.rankIndex ?? 0, current?.candidateCount ?? 1) : rank;
    const pick = pickFromPool(pool, intent, wanted);
    timelineStore.checkpoint();
    if (!timelineStore.applyDirectorPick(pick)) errorText.value = 'The Director could not make a show with the current song and lights.';
  } catch {
    errorText.value = 'The Director hit a problem and changed nothing. Try again, or choose the settings yourself under Advanced.';
  } finally {
    if (token === runToken) running.value = false;
  }
};

const makeShow = () => run(timelineStore.directorIntent, 0, 'Making a new show');
const tryAnother = () => run(choice.value?.intent ?? timelineStore.directorIntent, 'next', 'Trying another show');

/** Before a Director show exists a feel is only selected; afterwards choosing one makes the show again in that feel. */
const chooseIntent = (intent: DirectorIntent) => {
  if (running.value || intent === timelineStore.directorIntent) return;
  timelineStore.setDirectorIntent(intent);
  if (choice.value) void run(intent, 0, `The ${DIRECTOR_INTENT_LABELS[intent]} feel`);
};

watch(
  () => audioStore.songKey,
  () => {
    runToken++;
    running.value = false;
    errorText.value = '';
  }
);

onBeforeUnmount(() => {
  runToken++;
});
</script>

<style scoped>
.director-card {
  margin: 0 0 16px;
  padding: 14px 16px;
  border: 1px solid rgba(255, 255, 255, 0.18);
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.04);
  color: #d0d0d0;
  max-width: 100%;
  box-sizing: border-box;
}

.director-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
}

.director-title {
  margin: 0;
}

.director-badge {
  padding: 1px 10px;
  border-radius: 10px;
  font-size: 12px;
  font-weight: 700;
  color: #ffd580;
  background: rgba(245, 166, 35, 0.16);
  border: 1px solid rgba(245, 166, 35, 0.65);
}

.director-lead,
.director-intent-hint,
.director-note {
  margin: 6px 0 0;
  font-size: 13px;
  line-height: 1.45;
}

.director-intent-hint {
  font-size: 12px;
  opacity: 0.85;
}

.director-intents,
.director-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 10px;
}

.director-intent {
  flex: 1 1 90px;
  padding: 8px 12px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.25);
  background: transparent;
  color: inherit;
  cursor: pointer;
}

.director-intent.active {
  border-color: #7fdc8f;
  background: rgba(127, 220, 143, 0.14);
  color: #fff;
  font-weight: 700;
}

.director-make,
.director-another {
  flex: 1 1 140px;
  padding: 9px 14px;
  border-radius: 6px;
  cursor: pointer;
}

.director-pick-count {
  margin-left: 6px;
  font-size: 12px;
  opacity: 0.85;
}

.director-intent:disabled,
.director-make:disabled,
.director-another:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.director-progress {
  margin: 10px 0 0;
  font-size: 13px;
  color: #ffd580;
}

.director-error {
  margin: 10px 0 0;
  font-size: 13px;
  color: #ff9c9c;
  word-break: break-word;
}

.director-explanation {
  margin-top: 12px;
  padding: 10px 12px;
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.05);
  font-size: 13px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.director-explanation p {
  margin: 0 0 6px;
}

.director-explanation.updating {
  opacity: 0.55;
}

.director-headline {
  font-size: 15px;
  font-weight: 700;
  color: #fff;
}

.director-watchout {
  color: #ffd580;
}

.director-show-plan {
  color: #b8c4d8;
  font-size: 13px;
  border-left: 2px solid rgba(143, 240, 182, 0.45);
  padding-left: 10px;
}
</style>
