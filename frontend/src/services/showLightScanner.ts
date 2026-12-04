import { homeAssistantService, type GroupedShow } from './homeAssistantService';
import { MAX_CONSECUTIVE_SERVER_ERRORS, READ_TIMEOUT_MS, describeStop, isAuthError, isServerTrouble, isTimeout, type CancelReason, type ReadJob, type StopReason } from './scriptReadPolicy';

/**
 * Read-only scan of the user's Home Assistant scripts to find the lights and switches their shows use.
 * Only GETs go out: the script list (`/states`) and each script's stored config
 * (`/config/script/config/<id>`), through the existing dev proxy and service.
 */

/** Hard cap on reads in one scan, whatever the scope. */
export const SCAN_MAX_READS = 120;

/** A script with fewer than this many steps and no delay or parallel block is treated as a small utility script. */
export const SHOW_MIN_STEPS = 5;

/** Shown to the user as a tooltip; keep it equal to `isShowLike`. */
export const SHOW_HEURISTIC_TEXT =
  `A script counts as a show when it has at least one light.*, switch.* or lifx.* action and also a delay, a parallel block, or ${SHOW_MIN_STEPS} or more steps in total. ` +
  'Smaller scripts (for example one lamp call with no delay) are ignored, so a lamp script does not add its light. ' +
  'Templated entity ids ({{ … }}) cannot be resolved and are skipped. You can untick anything afterwards.';

const LIGHT_ACTION_DOMAINS = new Set(['light', 'switch', 'lifx']);
const MAX_DEPTH = 40;

export interface ScriptAnalysis {
  /** light.*, switch.* and lifx.* actions found anywhere in the script */
  lightActions: number;
  hasDelay: boolean;
  hasParallel: boolean;
  /** action, delay, wait, parallel, repeat, choose, if and similar step objects, counted recursively */
  steps: number;
  /** distinct entity ids (lowercase) that were written out literally and exist in the known list */
  entityIds: string[];
  /** entity ids written as templates, which are not evaluated */
  unresolved: number;
  /** script entity ids this script starts (`script.turn_on` targets or a direct `script.<name>` call) */
  referencedScripts: string[];
}

const STEP_KEYS = ['action', 'service', 'delay', 'wait_template', 'wait_for_trigger', 'parallel', 'repeat', 'choose', 'if', 'event', 'stop'];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Own property only (in would also match inherited names). */
const hasOwn = (node: object, key: string) => Object.prototype.hasOwnProperty.call(node, key);

const isTemplate = (text: string) => text.includes('{{') || text.includes('{%');

/** String or list of strings; a string may hold several ids separated by commas (Home Assistant accepts that). */
const idsFrom = (value: unknown): string[] => {
  if (typeof value === 'string') {
    // A template may contain commas (`{{ a, b }}`): never split it.
    if (isTemplate(value)) return [value];
    return value.split(',').map(part => part.trim()).filter(Boolean);
  }
  if (Array.isArray(value)) return value.flatMap(item => (typeof item === 'string' ? idsFrom(item) : []));
  return [];
};

export const analyzeScriptConfig = (config: unknown, knownIds: ReadonlySet<string>): ScriptAnalysis => {
  const found = new Set<string>();
  const result: ScriptAnalysis = { lightActions: 0, hasDelay: false, hasParallel: false, steps: 0, entityIds: [], unresolved: 0, referencedScripts: [] };
  const referenced = new Set<string>();

  const visit = (node: unknown, depth: number) => {
    if (depth > MAX_DEPTH) return;
    if (Array.isArray(node)) {
      node.forEach(child => visit(child, depth + 1));
      return;
    }
    if (!isRecord(node)) return;

    if (STEP_KEYS.some(key => hasOwn(node, key))) result.steps += 1;
    if (hasOwn(node, 'delay')) result.hasDelay = true;
    if (hasOwn(node, 'parallel')) result.hasParallel = true;

    const actionName = typeof node.action === 'string' ? node.action : typeof node.service === 'string' ? node.service : '';
    const domain = actionName.split('.')[0]?.trim().toLowerCase();
    if (domain === 'script' && !isTemplate(actionName)) {
      // Same rule as scriptParser: `script.turn_on` targets, or a direct `script.<name>` call.
      const target = isRecord(node.target) ? node.target : {};
      const data = isRecord(node.data) ? node.data : {};
      if (actionName.toLowerCase() === 'script.turn_on') {
        for (const raw of [...idsFrom(target.entity_id), ...idsFrom(data.entity_id), ...idsFrom(node.entity_id)]) {
          if (!isTemplate(raw) && raw.toLowerCase().startsWith('script.')) referenced.add(raw.toLowerCase());
        }
      } else if (!['script.reload', 'script.turn_off', 'script.toggle'].includes(actionName.toLowerCase())) {
        referenced.add(actionName.toLowerCase());
      }
    }
    if (actionName.includes('.') && !isTemplate(actionName) && LIGHT_ACTION_DOMAINS.has(domain)) {
      result.lightActions += 1;
      const target = isRecord(node.target) ? node.target : {};
      const data = isRecord(node.data) ? node.data : {};
      for (const raw of [...idsFrom(target.entity_id), ...idsFrom(data.entity_id), ...idsFrom(node.entity_id)]) {
        if (isTemplate(raw)) {
          result.unresolved += 1;
          continue;
        }
        const id = raw.toLowerCase();
        if (knownIds.has(id)) found.add(id);
      }
    }

    Object.values(node).forEach(child => visit(child, depth + 1));
  };

  visit(config, 0);
  result.entityIds = [...found];
  result.referencedScripts = [...referenced];
  return result;
};

/** The exact rule from `SHOW_HEURISTIC_TEXT`. */
export const isShowLike = (analysis: ScriptAnalysis): boolean =>
  analysis.lightActions >= 1 && (analysis.hasDelay || analysis.hasParallel || analysis.steps >= SHOW_MIN_STEPS);

export interface ScanProgress {
  /** reads finished so far */
  done: number;
  /** reads planned so far; grows when a script starts another script that was not in the list */
  total: number;
  /** the script being read now, when a read is in flight */
  current?: string;
}

/** What one read told us about one script. */
export interface ScannedScript {
  counted: boolean;
  entities: string[];
  unresolved: number;
}

export interface ScanResult {
  /** per script that was read successfully */
  scripts: Record<string, ScannedScript>;
  /** entity id -> number of counted scripts using it, for this scan only */
  usage: Map<string, number>;
  scriptsRequested: number;
  scriptsRead: number;
  /** read, but too small to count as a show */
  scriptsIgnoredSmall: number;
  /** read and counted as shows */
  scriptsCounted: number;
  scriptsUnreadable: number;
  /** not read: over the cap, cancelled or stopped early */
  scriptsNotRead: number;
  /** scripts added to the scan because a coordinator starts them (their names did not match the show) */
  scriptsFollowed: number;
  /** templated entity references inside counted shows */
  unresolved: number;
  /** set when the scan stopped before reading everything because Home Assistant is struggling */
  stopReason?: StopReason;
  /** true when the user (or leaving the step) cancelled before every script was read */
  cancelled: boolean;
  cancelReason: CancelReason | null;
}

/**
 * Read the given scripts one at a time and work out which lights they use. Only GETs. Releases `job` when done.
 *
 * Reads are never aborted by us: after the job is cancelled no new read is issued and the read already in flight is
 * left to finish. The first timeout stops the scan at once (that read is still running on Home Assistant, so nothing
 * more is queued behind it, and the read lock stays closed for a cooldown). A 401 stops it too. Other server errors
 * stop it after 3 in a row. A 404 or an empty config is that script's own problem and does not count.
 *
 * `liveScriptIds`, when given, lets the scan follow `script.turn_on` targets of a coordinator whose per-light
 * scripts do not share the show's name. Followed scripts count against `SCAN_MAX_READS`.
 */
export const scanScriptsForLights = async (
  scriptIds: readonly string[],
  knownIds: ReadonlySet<string>,
  onProgress: (progress: ScanProgress) => void,
  job: ReadJob,
  liveScriptIds?: ReadonlySet<string>
): Promise<ScanResult> => {
  const queue = scriptIds.slice(0, SCAN_MAX_READS);
  const planned = new Set(queue);
  const result: ScanResult = {
    scripts: {},
    usage: new Map(),
    scriptsRequested: scriptIds.length,
    scriptsRead: 0,
    scriptsIgnoredSmall: 0,
    scriptsCounted: 0,
    scriptsUnreadable: 0,
    scriptsNotRead: 0,
    scriptsFollowed: 0,
    unresolved: 0,
    cancelled: false,
    cancelReason: null
  };
  let attempted = 0;
  let failuresInARow = 0;
  try {
    for (let index = 0; index < queue.length; index++) {
      if (job.signal.aborted || result.stopReason) break;
      const scriptId = queue[index];
      onProgress({ done: attempted, total: queue.length, current: scriptId });
      try {
        const config = await homeAssistantService.getScriptConfig(scriptId, { timeout: READ_TIMEOUT_MS });
        failuresInARow = 0;
        result.scriptsRead += 1;
        const analysis = analyzeScriptConfig(config, knownIds);
        const counted = isShowLike(analysis);
        result.scripts[scriptId] = { counted, entities: analysis.entityIds, unresolved: analysis.unresolved };
        if (counted) {
          result.scriptsCounted += 1;
          result.unresolved += analysis.unresolved;
          analysis.entityIds.forEach(id => result.usage.set(id, (result.usage.get(id) ?? 0) + 1));
        } else {
          result.scriptsIgnoredSmall += 1;
        }
        if (liveScriptIds) {
          for (const referenced of analysis.referencedScripts) {
            if (planned.has(referenced) || !liveScriptIds.has(referenced) || queue.length >= SCAN_MAX_READS) continue;
            planned.add(referenced);
            queue.push(referenced);
            result.scriptsFollowed += 1;
            result.scriptsRequested += 1;
          }
        }
      } catch (error) {
        result.scriptsUnreadable += 1;
        if (isTimeout(error)) {
          job.markTimedOut();
          result.stopReason = 'timeout';
        } else if (isAuthError(error)) {
          result.stopReason = 'auth';
        } else if (isServerTrouble(error)) {
          failuresInARow += 1;
          if (failuresInARow >= MAX_CONSECUTIVE_SERVER_ERRORS) result.stopReason = 'errors';
        } else {
          failuresInARow = 0;
        }
      }
      attempted += 1;
      onProgress({ done: attempted, total: queue.length });
    }
  } finally {
    job.release();
  }
  result.scriptsNotRead = result.scriptsRequested - attempted;
  // Three failures in a row on the very last scripts is just a finished scan; a timeout or a rejected token is always worth saying.
  if (result.stopReason === 'errors' && result.scriptsNotRead === 0) result.stopReason = undefined;
  // Cancelled means the job was cancelled, whatever else happened: even if the last read finished or a stop reason is set,
  // the caller must not tick anything from a cancelled scan. scriptsNotRead says whether anything was left unread.
  result.cancelled = job.signal.aborted;
  result.cancelReason = result.cancelled ? job.cancelReason : null;
  return result;
};

/** One-line summary for the Browse panel. */
export const describeScan = (result: ScanResult): string => {
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  if (result.scriptsRequested === 0) return 'There are no scripts to scan.';
  const parts = [
    `Found ${plural(result.usage.size, 'light')} used by ${result.scriptsCounted} of ${plural(result.scriptsRequested, 'script')}`
  ];
  if (result.scriptsFollowed > 0) parts.push(`${plural(result.scriptsFollowed, 'script')} added because the coordinator starts them`);
  if (result.scriptsIgnoredSmall > 0) parts.push(`${plural(result.scriptsIgnoredSmall, 'small utility script')} ignored`);
  if (result.scriptsUnreadable > 0) parts.push(`${plural(result.scriptsUnreadable, 'script')} unreadable`);
  if (result.stopReason) parts.push(describeStop(result.stopReason));
  if (result.cancelled) {
    parts.push(
      result.cancelReason === 'left-step' ? 'cancelled because you left this step'
        : result.cancelReason === 'start-over' ? 'cancelled by Start Over'
          : 'cancelled'
    );
  }
  if (result.scriptsNotRead > 0) parts.push(`${plural(result.scriptsNotRead, 'script')} not read${result.stopReason || result.cancelled ? '' : ` (limit ${SCAN_MAX_READS})`}`);
  if (result.unresolved > 0) parts.push(`${plural(result.unresolved, 'templated reference')} skipped`);
  return `${parts.join('; ')}.`;
};

/** Script entity ids a show scan reads first: the coordinator, its per-light scripts, or its single script. */
export const showScriptIds = (show: GroupedShow): string[] => {
  const ids = [show.coordinator?.entity_id, ...show.partScripts.map(s => s.entity_id), show.singleScript?.entity_id];
  return [...new Set(ids.filter((id): id is string => !!id))];
};