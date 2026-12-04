import { reactive } from 'vue';
import { ScriptConfigReadError } from './homeAssistantService';

/**
 * Rules for reading script configs from Home Assistant (`GET /config/script/config/<id>`).
 *
 * Measured on the user's server: about 9 s per read. scripts.yaml is 3.7 MB and Home Assistant parses all of it
 * for every read, and serializes the reads behind a lock. A read the browser gives up on keeps running there. So:
 * read one script at a time, never abort a read to start another, stop at the first timeout (that read is still
 * running on Home Assistant), and keep new reads closed for a cooldown after one.
 */

/** Per-read timeout. The dev proxy waits at least this long (see `haDynamicProxy` in vite.config.ts). */
export const READ_TIMEOUT_MS = 100_000;
export const READ_TIMEOUT_SECONDS = READ_TIMEOUT_MS / 1000;
export const MAX_CONSECUTIVE_SERVER_ERRORS = 3;
export const SECONDS_PER_READ = 9;
/** After a timed-out read, no new multi-read job may start for this long: the abandoned read is still running. */
export const TIMEOUT_COOLDOWN_MS = 120_000;

/** "about 1.5 min" for 11 reads, "about 11 min" for 70. */
export const estimateReadTime = (reads: number): string => {
  const seconds = reads * SECONDS_PER_READ;
  if (seconds < 90) return `about ${Math.max(10, Math.round(seconds / 10) * 10)} s`;
  const minutes = seconds / 60;
  return `about ${minutes < 5 ? Math.round(minutes * 2) / 2 : Math.round(minutes)} min`;
};

export const formatElapsed = (ms: number): string => {
  const total = Math.max(0, Math.floor(ms / 1000));
  return total < 60 ? `${total} s` : `${Math.floor(total / 60)} min ${String(total % 60).padStart(2, '0')} s`;
};

const readErrorKind = (error: unknown) => (error instanceof ScriptConfigReadError ? error.kind : undefined);

/** A failed read that says Home Assistant itself is struggling, not that one script is unreadable. */
export const isServerTrouble = (error: unknown): boolean => {
  const kind = readErrorKind(error);
  return kind !== 'missing' && kind !== 'empty';
};
export const isTimeout = (error: unknown): boolean => readErrorKind(error) === 'timeout';
export const isAuthError = (error: unknown): boolean => readErrorKind(error) === 'auth';

/** Why a multi-read job stopped before it read everything. */
export type StopReason = 'timeout' | 'auth' | 'errors';

export const describeStop = (reason: StopReason): string =>
  reason === 'timeout'
    ? `stopped at the first timeout: Home Assistant did not answer within ${READ_TIMEOUT_SECONDS} s and may still be working on that read, so wait a couple of minutes`
    : reason === 'auth'
      ? 'stopped: Home Assistant rejected the token (check the connection settings)'
      : `stopped after ${MAX_CONSECUTIVE_SERVER_ERRORS} failed reads in a row (Home Assistant is slow or busy; try again later)`;

export type CancelReason = 'user' | 'left-step' | 'start-over' | 'unmounted';

/** Shared, reactive: UI disables its buttons from this, and a banner or message can show the cooldown. */
export const readLock = reactive({ label: '', step: 0, cooldownUntil: 0 });

export const cooldownSecondsLeft = (now = Date.now()): number => Math.max(0, Math.ceil((readLock.cooldownUntil - now) / 1000));

export const cooldownMessage = (seconds: number): string =>
  `Home Assistant is still working on the last read; try again in ${seconds} s.`;

/** Why a new multi-read job cannot start right now, or null. */
export const readLockBlockReason = (now = Date.now()): string | null => {
  if (readLock.label) return `Home Assistant is still being read for ${readLock.label}. Wait for that to finish first.`;
  const left = cooldownSecondsLeft(now);
  return left > 0 ? cooldownMessage(left) : null;
};

export interface ReadJob {
  /** Aborted when the job is cancelled. Cancelling stops new reads; it never aborts a read in flight. */
  signal: AbortSignal;
  readonly cancelReason: CancelReason | null;
  cancel(reason: CancelReason): void;
  /** Call when a read timed out: closes the read lock for the cooldown when the job is released. */
  markTimedOut(): void;
  /** Always call (finally). */
  release(): void;
}

let current: { controller: AbortController; reason: CancelReason | null; timedOut: boolean; label: string } | null = null;

/**
 * Only one multi-read job at a time, and none during the cooldown after a timeout, so reads never overlap on
 * Home Assistant. `step` is the wizard step that owns the job; leaving that step cancels it.
 */
export const startReadJob = (label: string, step: number): ReadJob => {
  const blocked = readLockBlockReason();
  if (blocked) throw new Error(blocked);
  const job = { controller: new AbortController(), reason: null as CancelReason | null, timedOut: false, label };
  current = job;
  readLock.label = label;
  readLock.step = step;
  return {
    signal: job.controller.signal,
    get cancelReason() {
      return job.reason;
    },
    cancel(reason) {
      if (job.controller.signal.aborted) return;
      job.reason = reason;
      job.controller.abort();
    },
    markTimedOut() {
      job.timedOut = true;
    },
    release() {
      if (current !== job) return;
      current = null;
      readLock.label = '';
      readLock.step = 0;
      if (job.timedOut) readLock.cooldownUntil = Date.now() + TIMEOUT_COOLDOWN_MS;
    }
  };
};

/** Cancel the running job when the user is no longer on the step that started it. */
export const cancelReadJobsOutsideStep = (step: number) => {
  if (current && readLock.step !== step) cancelCurrent('left-step');
};

export const cancelAllReadJobs = (reason: CancelReason) => cancelCurrent(reason);

function cancelCurrent(reason: CancelReason) {
  if (!current || current.controller.signal.aborted) return;
  current.reason = reason;
  current.controller.abort();
}

/** Wizard steps that own a read job: leaving the step cancels it. */
export const STEP_LOAD = 1;
export const STEP_DESIGN = 2;
