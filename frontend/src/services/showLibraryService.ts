/**
 * Browser-local library of saved shows and cached song analyses (IndexedDB), plus
 * `.lightshow.json` export/import, so a song is analyzed once and a show reloads without re-analysis.
 */
import { reactive } from 'vue';
import type { AudioAnalysisResult } from '../types/models';
import { useAudioStore } from '../stores/audioStore';
import { useLightsStore } from '../stores/lightsStore';
import { useTimelineStore } from '../stores/timelineStore';
import { loadUserAssets, mergeUserAssets } from './houseAnchors3d';
import { DEFAULT_PULSE_LOCK_SETTINGS, isLegacyPulseLockSettings } from './pulseLock';
import { sanitizeVisualConcept } from './visualConceptPass';
import { sanitizeDirectorChoice, type DirectorChoice } from './showDirector';
import { carryOverInShow } from './lightsInShow';
import { normalizeShow, showIdFor, slug, type SavedShow } from './showNormalize';

// The pure validation lives in showNormalize.ts (no Vue, so the checks run it); these re-exports keep the old import path.
export { normalizeShow, showIdFor, type SavedShow };

const DB_NAME = 'audioanalyzer_library';
const DB_VERSION = 1;
const STORE = 'shows';
const FILE_FORMAT = 'audioanalyzer.lightshow';
const FILE_VERSION = 1;
const MAX_IMPORT_BYTES = 25 * 1024 * 1024;

/** The show currently open in the designer, so "Save Show" updates the same library entry. */
export const showLibraryState = reactive<{ currentShowId: string | null; mqttTopic: string | null; revision: number }>({
  currentShowId: null,
  mqttTopic: null,
  revision: 0
});

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

let dbPromise: Promise<IDBDatabase> | null = null;

const openDb = (): Promise<IDBDatabase> => {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('This browser does not support IndexedDB, so shows cannot be saved locally. Use Export instead.'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Could not open the show library.'));
  });
  dbPromise.catch(() => {
    dbPromise = null;
  });
  return dbPromise;
};

const run = async <T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
  const db = await openDb();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const request = action(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(request.result);
    tx.onerror = () => reject(tx.error ?? request.error ?? new Error('Show library request failed.'));
    tx.onabort = () => reject(tx.error ?? new Error('Show library request was aborted (storage may be full).'));
  });
};

class ShowLibraryService {
  async listShows(): Promise<SavedShow[]> {
    const shows = await run<SavedShow[]>('readonly', store => store.getAll() as IDBRequest<SavedShow[]>);
    return shows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async getShow(id: string): Promise<SavedShow | undefined> {
    return run<SavedShow | undefined>('readonly', store => store.get(id) as IDBRequest<SavedShow | undefined>);
  }

  async saveShow(show: SavedShow): Promise<SavedShow> {
    const record = clone({ ...show, updatedAt: new Date().toISOString() });
    await run('readwrite', store => store.put(record));
    showLibraryState.revision++;
    return record;
  }

  async deleteShow(id: string): Promise<void> {
    await run('readwrite', store => store.delete(id));
    if (showLibraryState.currentShowId === id) showLibraryState.currentShowId = null;
    showLibraryState.revision++;
  }

  /** Cache a fresh analysis as soon as it completes; keeps any lights/effects already saved for that song. */
  async cacheAnalysis(audioFileName: string, analysisResult: AudioAnalysisResult): Promise<SavedShow> {
    const id = showIdFor(audioFileName);
    const existing = await this.getShow(id).catch(() => undefined);
    const show: SavedShow = {
      id,
      name: existing?.name ?? audioFileName.replace(/\.[^/.]+$/, ''),
      updatedAt: new Date().toISOString(),
      audioFileName,
      duration: analysisResult.duration,
      bpm: analysisResult.bpm,
      analysisResult,
      lights: existing?.lights ?? [],
      effects: existing?.effects ?? [],
      globalEffects: existing?.globalEffects ?? [],
      mqttTopic: existing?.mqttTopic,
      userAssets: existing?.userAssets,
      chaseMarkers: existing?.chaseMarkers,
      timingMarks: existing?.timingMarks,
      showSections: existing?.showSections,
      // a brand-new cached song gets the new default stored explicitly (a file with no settings reads as an old show, Pulse Lock off)
      pulseLock: existing ? existing.pulseLock : { ...DEFAULT_PULSE_LOCK_SETTINGS },
      ...(sanitizeVisualConcept(existing?.visualConcept) === 'piano_keys' ? { visualConcept: 'piano_keys' as const } : {}), // sanitized: a cached file may hold anything
      ...(sanitizeDirectorChoice(existing?.directorChoice) ? { directorChoice: sanitizeDirectorChoice(existing?.directorChoice) as DirectorChoice } : {}), // sanitized like the concept above
      lastGenerated: existing?.lastGenerated
    };
    const saved = await this.saveShow(show);
    showLibraryState.currentShowId = saved.id;
    return saved;
  }

  /** Snapshot of the designer (lights, timeline, analysis). Throws when nothing is analyzed yet. */
  buildCurrentShow(name?: string, mqttTopic?: string): SavedShow {
    const audioStore = useAudioStore();
    const lightsStore = useLightsStore();
    const timelineStore = useTimelineStore();
    if (!audioStore.analysisResult) throw new Error('Analyze or load a song before saving a show.');
    const showName = (name?.trim() || audioStore.analysisLabel || audioStore.audioFile?.name.replace(/\.[^/.]+$/, '') || 'Light Show').slice(0, 200);
    const audioFileName = audioStore.audioFile?.name;
    const id = showLibraryState.currentShowId ?? showIdFor(audioFileName || showName);
    const userAssets = loadUserAssets();
    return clone({
      id,
      name: showName,
      updatedAt: new Date().toISOString(),
      audioFileName,
      duration: audioStore.analysisResult.duration,
      bpm: audioStore.analysisResult.bpm,
      analysisResult: audioStore.analysisResult,
      lights: lightsStore.lights,
      effects: timelineStore.effects,
      globalEffects: timelineStore.globalEffects,
      mqttTopic: mqttTopic ?? showLibraryState.mqttTopic ?? undefined,
      userAssets: userAssets.length > 0 ? userAssets : undefined,
      chaseMarkers: timelineStore.chaseMarkers.length > 0 ? timelineStore.chaseMarkers : undefined,
      timingMarks: timelineStore.timingMarks.length > 0 ? timelineStore.timingMarks : undefined,
      lyricWords: timelineStore.lyricWords.length > 0 ? timelineStore.lyricWords : undefined,
      showSections: timelineStore.showSections ?? undefined,
      pulseLock: isLegacyPulseLockSettings(timelineStore.pulseLock) ? undefined : timelineStore.pulseLock,
      ...(timelineStore.visualConcept === 'off' ? {} : { visualConcept: timelineStore.visualConcept }), // omitted when off: older shows stay byte-identical
      // omitted when the Director was not used; flagged customised when the show was changed after the pick
      ...(timelineStore.directorChoice ? { directorChoice: timelineStore.isDirectorCustomised ? { ...timelineStore.directorChoice, customised: true as const } : timelineStore.directorChoice } : {}),
      lastGenerated: timelineStore.lastGenerated ?? undefined
    });
  }

  async saveCurrentShow(name?: string, mqttTopic?: string): Promise<SavedShow> {
    const saved = await this.saveShow(this.buildCurrentShow(name, mqttTopic));
    showLibraryState.currentShowId = saved.id;
    return saved;
  }

  /**
   * Open a saved show in the designer without re-analyzing. A cached song with no lights keeps
   * the lights already configured.
   */
  loadShowIntoDesigner(show: SavedShow): void {
    const audioStore = useAudioStore();
    const lightsStore = useLightsStore();
    const timelineStore = useTimelineStore();
    const safe = normalizeShow(clone(show));
    timelineStore.stopSectionPreview(); // a running section preview belongs to the previous show
    audioStore.loadCachedShowAnalysis(safe.analysisResult, safe.name);
    // added 3D props are merged by id, never removing the ones already in this browser
    if (safe.userAssets) mergeUserAssets(safe.userAssets);
    if (safe.lights.length > 0) {
      // capabilities read from HA after the show was saved are newer than the file's copy
      const current = new Map(lightsStore.lights.map(l => [l.entityId, l]));
      lightsStore.replaceLights(safe.lights.map(light => {
        const existing = current.get(light.entityId);
        if (!existing) return light;
        return {
          ...carryOverInShow(light, existing),
          supportedEffects: existing.supportedEffects ?? light.supportedEffects,
          supportedMusicModes: existing.supportedMusicModes ?? light.supportedMusicModes,
          musicModeEntityId: existing.musicModeEntityId ?? light.musicModeEntityId,
          // the scene list belongs to the scene entity: a newer read of the same entity wins, a different entity keeps the file's list
          ...(light.sceneEntityId && existing.sceneEntityId === light.sceneEntityId && existing.sceneEffects
            ? { sceneEffects: existing.sceneEffects }
            : {})
        };
      }));
    }
    const lightIds = new Set(lightsStore.lights.map(l => l.id));
    timelineStore.loadEffects(safe.effects.filter(e => lightIds.has(e.lightId)), safe.globalEffects);
    // after the analysis is loaded: marker bounds depend on the song length. A show without markers clears them.
    timelineStore.setChaseData(safe.chaseMarkers, safe.timingMarks);
    timelineStore.setLyricWords(safe.lyricWords ?? []);
    timelineStore.setShowSections(safe.showSections);
    timelineStore.setPulseLockSettings(safe.pulseLock); // a show file without stored settings is an old show: it loads with Pulse Lock off (only a new session starts with the default, on)
    timelineStore.setLastGenerated(safe.lastGenerated, true);
    timelineStore.setVisualConcept(safe.visualConcept); // after the snapshot sync: the concept saved with the show wins (a show with none loads with none)
    timelineStore.setDirectorChoice(safe.directorChoice); // a show the Director did not make loads with no choice (loadEffects cleared the old one)
    showLibraryState.currentShowId = safe.id;
    showLibraryState.mqttTopic = safe.mqttTopic ?? null;
  }

  exportShowFile(show: SavedShow): void {
    const payload = JSON.stringify({ format: FILE_FORMAT, version: FILE_VERSION, show }, null, 2);
    const blob = new Blob([payload], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${slug(show.name)}.lightshow.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /** Read and validate a `.lightshow.json` file, then add it to the library. */
  async importShowFile(file: File): Promise<SavedShow> {
    if (file.size > MAX_IMPORT_BYTES) throw new Error('That file is too large to be a light show (max 25 MB).');
    let parsed: unknown;
    try {
      parsed = JSON.parse(await file.text());
    } catch {
      throw new Error('That file is not valid JSON.');
    }
    const envelope = parsed as { format?: string; show?: unknown };
    const show = normalizeShow(envelope && envelope.format === FILE_FORMAT ? envelope.show : parsed);
    return this.saveShow(show);
  }
}

export const showLibraryService = new ShowLibraryService();
