import { computed, onScopeDispose, ref, shallowRef, watch, type Ref } from 'vue';
import { homeAssistantService, type HomeAssistantState } from '../services/homeAssistantService';
import { haStatesToLight3dStates } from '../services/houseLightStates';
import type { Light3dStates } from '../services/houseAnchors3d';
import type { Light } from '../types/models';

export const LIVE_POLL_MS = 1000;

const DESIGNER_LIVE_KEY = 'audioanalyzer_designer_live_preview';

export const isHaConfigured = (): boolean => {
  const config = homeAssistantService.loadConfigFromStorage();
  return !!config && (config.session === true || (!!config.url && !!config.token));
};

/**
 * Read-only Home Assistant state poller: one interval GETting the states list every second,
 * never overlapping requests and skipped while the tab is hidden. The saved config is re-read
 * on every tick, so "not configured" clears as soon as a config is saved anywhere.
 * The last good payload is kept on failure, on pause and on restart; only `clear()` drops it.
 */
function createHaLivePoller() {
  const configured = ref(false);
  const failures = ref(0);
  const lastError = ref('');
  const lastOk = ref<number | null>(null);
  const haStates = shallowRef<HomeAssistantState[] | null>(null);

  let timer: ReturnType<typeof setInterval> | null = null;
  let polling = false;
  let session = 0;

  const pollOnce = async () => {
    if (polling || document.hidden) return;
    configured.value = isHaConfigured();
    const config = homeAssistantService.loadConfigFromStorage();
    if (!configured.value || !config) return;
    polling = true;
    const mySession = session;
    try {
      if (!homeAssistantService.isInitialized()) homeAssistantService.initialize(config);
      const result = await homeAssistantService.getAllStates();
      if (mySession !== session) return; // stopped (or restarted) while the request was in flight
      haStates.value = result;
      failures.value = 0;
      lastOk.value = Date.now();
    } catch (error) {
      if (mySession !== session) return;
      failures.value += 1;
      lastError.value = error instanceof Error ? error.message : 'unknown error';
    } finally {
      polling = false;
    }
  };

  const resetStatus = () => {
    failures.value = 0;
    lastError.value = '';
    lastOk.value = null;
  };

  const isRunning = () => timer !== null;

  const stop = () => {
    if (timer) clearInterval(timer);
    timer = null;
    session += 1;
  };

  const start = () => {
    stop();
    resetStatus();
    configured.value = isHaConfigured();
    void pollOnce();
    timer = setInterval(() => void pollOnce(), LIVE_POLL_MS);
  };

  const clear = () => {
    haStates.value = null;
    resetStatus();
  };

  /** Re-read the saved config (for example after the HA connection modal saves) and restart if running. */
  const restart = () => {
    if (isRunning()) start();
    else configured.value = isHaConfigured();
  };

  return { configured, failures, lastError, lastOk, haStates, isRunning, start, stop, clear, restart };
}

type HaLivePoller = ReturnType<typeof createHaLivePoller>;

const toLightStates = (poller: HaLivePoller, getLights: () => Light[]) =>
  computed<Light3dStates | null>(() =>
    poller.haStates.value ? haStatesToLight3dStates(getLights(), poller.haStates.value) : null
  );

/**
 * A private live session owned by the calling component (the kiosk). It polls while `enabled`
 * is true and stops when `enabled` turns off or the owning scope is disposed.
 * `states` is null until the first successful poll after enabling. Lights missing from HA are off.
 */
export function useHaLiveLightStates(enabled: Readonly<Ref<boolean>>, getLights: () => Light[]) {
  const poller = createHaLivePoller();

  watch(
    enabled,
    on => {
      if (on) {
        poller.start();
      } else {
        poller.stop();
        poller.clear();
      }
    },
    { immediate: true }
  );

  onScopeDispose(poller.stop);

  const { configured, failures, lastError, lastOk, restart } = poller;
  return { configured, failures, lastError, lastOk, states: toLightStates(poller, getLights), restart };
}

// --- designer: one shared session for every Live toggle ---

const readDesignerLiveEnabled = (): boolean => {
  try {
    return localStorage.getItem(DESIGNER_LIVE_KEY) === '1';
  } catch {
    return false;
  }
};

const designerPoller = createHaLivePoller();
const designerLiveEnabled = ref(readDesignerLiveEnabled());
let activeDesignerViews = 0;
let syncQueued = false;

// Coalesced to a microtask so a step switch (one view hides, another shows in the same
// render flush) keeps the session running instead of stopping and restarting it.
const syncDesignerPoll = () => {
  if (syncQueued) return;
  syncQueued = true;
  queueMicrotask(() => {
    syncQueued = false;
    const want = designerLiveEnabled.value && activeDesignerViews > 0;
    if (want && !designerPoller.isRunning()) designerPoller.start();
    else if (!want && designerPoller.isRunning()) designerPoller.stop();
    if (!designerLiveEnabled.value) designerPoller.clear();
  });
};

const setDesignerLiveEnabled = (on: boolean) => {
  designerLiveEnabled.value = on;
  try {
    localStorage.setItem(DESIGNER_LIVE_KEY, on ? '1' : '0');
  } catch {
    // preference simply is not remembered
  }
  syncDesignerPoll();
};

/**
 * The designer's Live mirror. Every caller shares one enabled flag (remembered in localStorage)
 * and one poll, which runs only while Live is on and at least one caller is `active`
 * (its step is the visible one). Turning Live off anywhere turns it off everywhere.
 */
export function useDesignerLiveLightStates(active: Readonly<Ref<boolean>>, getLights: () => Light[]) {
  let counted = false;
  const setCounted = (on: boolean) => {
    if (on === counted) return;
    counted = on;
    activeDesignerViews += on ? 1 : -1;
    syncDesignerPoll();
  };

  watch(active, setCounted, { immediate: true, flush: 'sync' });
  onScopeDispose(() => setCounted(false));

  const enabled = computed({
    get: () => designerLiveEnabled.value,
    set: setDesignerLiveEnabled
  });
  const { configured, failures, lastError, lastOk, restart } = designerPoller;
  return { enabled, configured, failures, lastError, lastOk, states: toLightStates(designerPoller, getLights), restart };
}
