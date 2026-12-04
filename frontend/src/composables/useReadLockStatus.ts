import { computed, onMounted, onUnmounted, ref } from 'vue';
import { cooldownMessage, cooldownSecondsLeft, readLock } from '../services/scriptReadPolicy';

/**
 * Reactive view of the shared Home Assistant read lock: whether a multi-read job is running anywhere and how many
 * seconds of the post-timeout cooldown are left. Used to disable buttons and to show the cooldown message.
 */
export const useReadLockStatus = () => {
  const now = ref(Date.now());
  let timer: ReturnType<typeof setInterval> | undefined;
  onMounted(() => {
    timer = setInterval(() => {
      now.value = Date.now();
    }, 1000);
  });
  onUnmounted(() => {
    if (timer) clearInterval(timer);
  });

  const cooldownSeconds = computed(() => cooldownSecondsLeft(now.value));
  const cooldownText = computed(() => (cooldownSeconds.value > 0 ? cooldownMessage(cooldownSeconds.value) : ''));
  const busyLabel = computed(() => readLock.label);
  /** True while any job holds the lock or the cooldown after a timeout is running. */
  const locked = computed(() => !!readLock.label || cooldownSeconds.value > 0);
  return { cooldownSeconds, cooldownText, busyLabel, locked };
};
