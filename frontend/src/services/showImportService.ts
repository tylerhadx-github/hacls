/**
 * Load existing shows into the designer without re-analysis: grouped Home Assistant scripts
 * (read-only config API) and pasted/uploaded script YAML.
 */
import { homeAssistantService, type GroupedShow } from './homeAssistantService';
import {
  MAX_CONSECUTIVE_SERVER_ERRORS, READ_TIMEOUT_MS, READ_TIMEOUT_SECONDS, isAuthError, isServerTrouble, isTimeout, type CancelReason, type ReadJob, type StopReason
} from './scriptReadPolicy';
import { ScriptParser, type ParsedScript } from './scriptParser';
import { loadThroughCache, scriptConfigCache } from './scriptConfigCache';
import { showIdFor, showLibraryService, showLibraryState } from './showLibraryService';
import { installation } from './installation';
import { useAudioStore } from '../stores/audioStore';
import { useLightsStore } from '../stores/lightsStore';
import { useTimelineStore } from '../stores/timelineStore';

export interface ImportSummary {
  title: string;
  effectCount: number;
  lightCount: number;
  newLightCount: number;
  duration: number;
  analysis: 'cached' | 'synthetic' | 'kept';
  warnings: string[];
}

const parser = new ScriptParser();

/** Thrown when a Home Assistant show load is cancelled; nothing is loaded into the designer. */
export class ShowLoadCancelled extends Error {
  constructor(readonly readsFinished: number, readonly reason: CancelReason | null = 'user') {
    super(
      reason === 'left-step' ? 'Load discarded because you left this step. Nothing was loaded. A read that was already in progress may still finish on Home Assistant.'
        : reason === 'start-over' ? 'Load discarded because you started over. Nothing was loaded. A read that was already in progress may still finish on Home Assistant.'
          : 'Load cancelled. Nothing was loaded. A read that was already in progress may still finish on Home Assistant.'
    );
    this.name = 'ShowLoadCancelled';
  }
}

export interface FetchProgress {
  /** 1-based number of the read in progress */
  current: number;
  /** reads planned so far; grows when a coordinator names scripts that were not in the list */
  total: number;
  scriptId: string;
  /** true when this script comes from the cache (no Home Assistant read) */
  fromCache: boolean;
  /** scripts planned so far that come from the cache */
  cachedTotal: number;
  /** 1-based number of the Home Assistant read in progress; 0 until the first real read starts */
  readCurrent: number;
  /** Home Assistant reads planned so far (scripts not in the cache); grows when a coordinator names more scripts */
  readTotal: number;
}

export interface FetchGroupedShowOptions {
  onProgress?: (progress: FetchProgress) => void;
  /** The read job that owns the lock. Cancelling it stops new reads; `fetchGroupedShow` releases it. */
  job: ReadJob;
  /** Read every script of this show from Home Assistant again, ignoring (and replacing) the cached copies. */
  force?: boolean;
}

export interface FetchedShow {
  parsed: ParsedScript;
  /** scripts taken from the cache, and the oldest read time among them (ms since epoch) */
  cachedScripts: number;
  oldestCachedAt?: number;
  /** scripts read from Home Assistant in this load */
  readScripts: number;
  /** true when a part could not be read (a failed or missing script, or the load stopped early), so the show may be missing parts; the failures are listed in its warnings */
  incomplete: boolean;
}

const stopMessage = (reason: StopReason): string =>
  reason === 'timeout'
    ? `Home Assistant did not answer within ${READ_TIMEOUT_SECONDS} s and may still be working on that read. Wait a couple of minutes, then load again.`
    : reason === 'auth'
      ? 'Home Assistant rejected the token. Check your access token in the connection settings.'
      : `Stopped after ${MAX_CONSECUTIVE_SERVER_ERRORS} failed reads in a row (Home Assistant is slow or busy). Wait a minute and load it again.`;

/**
 * Fetch every script of a grouped show and merge them into one timeline. A coordinator's
 * `script.turn_on` targets are followed, so per-light scripts are found even when their
 * aliases do not match the song title.
 *
 * Reads are strictly one at a time (Home Assistant parses its whole scripts file per read, about 9 s each), each with a
 * `READ_TIMEOUT_MS` timeout. The first timeout or a rejected token stops the load at once; other failures that point at
 * Home Assistant itself stop it after 3 in a row. Always releases `options.job`.
 *
 * Scripts already in `scriptConfigCache` are not read again (unless `options.force`); each real read is saved to the
 * cache as soon as it succeeds, so a cancelled, timed-out or crashed load resumes where it stopped.
 */
export async function fetchGroupedShow(group: GroupedShow, options: FetchGroupedShowOptions): Promise<FetchedShow> {
  const { job } = options;
  try {
    const lightsStore = useLightsStore();
    const cache = scriptConfigCache;
    // Another tab may have changed or cleared the cache since this page last looked.
    await cache.refresh();
    const force = options.force === true;
    const parts: ParsedScript[] = [];
    const loaded = new Set<string>();
    const planned = new Set<string>();
    /** planned scripts that need a real Home Assistant read (not cached, or `force`) */
    const needRead = new Set<string>();
    const failures: string[] = [];
    let readsFinished = 0;
    let readNumber = 0;
    let cachedScripts = 0;
    let oldestCachedAt: number | undefined;
    let failuresInARow = 0;
    let stopReason: StopReason | undefined;
    const shouldStop = () => job.signal.aborted || stopReason !== undefined;

    const multiPart = !!group.coordinator || group.partScripts.length > 0;
    const order = multiPart
      ? [group.coordinator?.entity_id, ...group.partScripts.map(p => p.entity_id)]
      : [group.singleScript?.entity_id];
    const plan = (id: string) => {
      planned.add(id);
      if (force || !cache.has(id)) needRead.add(id);
    };
    for (const id of order) if (id) plan(id);
    // The cache may not evict this show's own scripts to make room while it is loading.
    const keep = new Set(planned);

    const loadPart = async (entityId: string): Promise<ParsedScript | undefined> => {
      if (loaded.has(entityId) || job.signal.aborted) return undefined;
      const fromCache = !force && cache.has(entityId);
      // A cached script costs nothing, so it is still used after a read has failed; only real reads stop.
      if (!fromCache && shouldStop()) return undefined;
      loaded.add(entityId);
      plan(entityId);
      keep.add(entityId);
      if (!fromCache) readNumber += 1;
      options.onProgress?.({
        current: loaded.size,
        total: planned.size,
        scriptId: entityId,
        fromCache,
        cachedTotal: planned.size - needRead.size,
        readCurrent: readNumber,
        readTotal: needRead.size
      });
      let didRead = false;
      let usedCache = false;
      try {
        // The read is saved to the cache the moment it succeeds, so a cancel or timeout later keeps it.
        const result = await loadThroughCache(
          cache,
          entityId,
          () => {
            didRead = true;
            return homeAssistantService.getScriptConfig(entityId, { timeout: READ_TIMEOUT_MS });
          },
          { force, keep }
        );
        usedCache = result.source === 'cache';
        const config = result.config as { alias?: string; sequence: any[] };
        failuresInARow = 0;
        const parsed = parser.parseHaScriptSequence(config.alias ?? entityId, config.sequence, lightsStore.lights);
        if (usedCache) {
          cachedScripts += 1;
          const at = result.fetchedAt;
          if (at !== undefined) oldestCachedAt = oldestCachedAt === undefined ? at : Math.min(oldestCachedAt, at);
        }
        parts.push(parsed);
        return parsed;
      } catch (error) {
        if (usedCache) {
          // The cached copy could not be used: drop it so the next load reads it fresh. This says nothing about Home Assistant.
          void cache.invalidate(entityId);
          failures.push(`The cached copy of ${entityId} could not be used and was dropped. Load the show again to read it from Home Assistant.`);
          return undefined;
        }
        const reason = error instanceof Error ? error.message : `${entityId} could not be read.`;
        if (isTimeout(error)) {
          job.markTimedOut();
          stopReason = 'timeout';
        } else if (isAuthError(error)) {
          stopReason = 'auth';
        } else {
          failures.push(reason);
          failuresInARow = isServerTrouble(error) ? failuresInARow + 1 : 0;
          if (failuresInARow >= MAX_CONSECUTIVE_SERVER_ERRORS) stopReason = 'errors';
        }
        return undefined;
      } finally {
        if (didRead) readsFinished += 1;
      }
    };

    if (multiPart) {
      if (group.coordinator) {
        const coordinator = await loadPart(group.coordinator.entity_id);
        for (const referenced of coordinator?.metadata.referencedScripts ?? []) plan(referenced);
        for (const referenced of coordinator?.metadata.referencedScripts ?? []) await loadPart(referenced);
      }
      for (const part of group.partScripts) await loadPart(part.entity_id);
    } else if (group.singleScript) {
      await loadPart(group.singleScript.entity_id);
    }

    if (job.signal.aborted) throw new ShowLoadCancelled(readsFinished, job.cancelReason);
    const withEffects = parts.filter(p => p.effects.length > 0);
    if (withEffects.length === 0) {
      throw new Error(stopReason ? stopMessage(stopReason) : (failures[0] ?? `No light commands were found in "${group.title}".`));
    }
    if (stopReason) failures.push(`${stopMessage(stopReason)} This show may be incomplete.`);
    const merged = parser.mergeParsedScripts(group.title, parts);
    merged.metadata.warnings = [...new Set([...(merged.metadata.warnings ?? []), ...failures])];
    return {
      parsed: merged,
      cachedScripts,
      oldestCachedAt,
      readScripts: readsFinished,
      incomplete: stopReason !== undefined || failures.length > 0
    };
  } finally {
    job.release();
  }
}

export function parseYamlShow(yaml: string): ParsedScript {
  return parser.parseScriptYaml(yaml, useLightsStore().lights);
}

/**
 * Put a parsed show into the designer: add missing lights, replace the timeline, and use a cached
 * analysis for the song when the library has one (otherwise a placeholder beat grid).
 */
export async function applyParsedShow(parsed: ParsedScript, title = parsed.alias): Promise<ImportSummary> {
  const audioStore = useAudioStore();
  const lightsStore = useLightsStore();
  const timelineStore = useTimelineStore();

  if (parsed.effects.length === 0) throw new Error('The script has no light commands to load.');

  const newLightCount = lightsStore.mergeLights(parsed.lights);
  const lightIdByEntity = new Map(lightsStore.lights.map(l => [l.entityId, l.id]));
  const parsedEntityById = new Map(parsed.lights.map(l => [l.id, l.entityId]));
  const knownIds = new Set(lightsStore.lights.map(l => l.id));
  const effects = parsed.effects
    .map(effect => {
      if (knownIds.has(effect.lightId)) return effect;
      const entityId = parsedEntityById.get(effect.lightId);
      const lightId = entityId ? lightIdByEntity.get(entityId) : undefined;
      return lightId ? { ...effect, lightId } : null;
    })
    .filter((e): e is NonNullable<typeof e> => e !== null);

  const showId = showIdFor(title);
  let analysis: ImportSummary['analysis'] = 'synthetic';
  const cached = await findCachedAnalysis(title, showId);
  const duration = Math.max(1, parsed.duration);
  // the loaded song is only reused when it is this show's song
  const sameSong = !!audioStore.audioFile && showIdFor(audioStore.audioFile.name) === showId;
  if (cached && cached.analysisResult.duration + 1 >= parsed.duration) {
    audioStore.loadCachedShowAnalysis(cached.analysisResult, title);
    analysis = 'cached';
  } else if (
    sameSong &&
    audioStore.analysisResult &&
    audioStore.analysisSource !== 'synthetic' &&
    audioStore.duration + 1 >= parsed.duration
  ) {
    analysis = 'kept';
  } else {
    audioStore.loadSyntheticAnalysis(duration + 1, title, 120);
  }
  audioStore.analysisLabel = title;

  timelineStore.loadEffects(effects);
  showLibraryState.currentShowId = cached?.id ?? showId;
  showLibraryState.mqttTopic = installation.mqtt.playTopic;

  return {
    title,
    effectCount: effects.length,
    lightCount: new Set(effects.map(e => e.lightId)).size,
    newLightCount,
    duration: parsed.duration,
    analysis,
    warnings: parsed.metadata.warnings ?? []
  };
}

async function findCachedAnalysis(title: string, showId: string) {
  try {
    const direct = await showLibraryService.getShow(showId);
    if (direct) return direct;
    const lower = title.toLowerCase();
    return (await showLibraryService.listShows()).find(
      show => show.name.toLowerCase() === lower || (show.audioFileName ?? '').toLowerCase().replace(/\.[^/.]+$/, '') === lower
    );
  } catch {
    return undefined;
  }
}
