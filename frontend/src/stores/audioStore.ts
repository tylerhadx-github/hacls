import { defineStore } from 'pinia';
import type { AudioAnalysisResult, TimelinePoint } from '../types/models';
import { songKeyFor } from '../services/planShow';

/** Where the current analysis came from. */
export type AnalysisSource = 'analyzed' | 'cached' | 'synthetic';

interface AudioState {
  audioFile: File | null;
  audioUrl: string | null;
  analysisResult: AudioAnalysisResult | null;
  isAnalyzing: boolean;
  analysisError: string | null;
  analysisSource: AnalysisSource | null;
  /** Song or show name for analyses loaded without an audio file. */
  analysisLabel: string | null;
}

const SYNTHETIC_RATE_HZ = 20;

const clampBand = (value: number): number => Math.max(0, Math.min(100, Math.round(value * 10) / 10));

/**
 * Placeholder 20 Hz timeline (bands 0..100) with a beat grid at `bpm`, so the timeline, preview
 * and exporter work for shows loaded from Home Assistant or YAML without the original audio.
 */
export const createSyntheticAnalysis = (durationSeconds: number, label: string, bpm = 120): AudioAnalysisResult => {
  const duration = Math.max(1, Number.isFinite(durationSeconds) ? durationSeconds : 1);
  const safeBpm = bpm > 0 && Number.isFinite(bpm) ? bpm : 120;
  const beatPeriod = 60 / safeBpm;
  const step = 1 / SYNTHETIC_RATE_HZ;
  const count = Math.floor(duration * SYNTHETIC_RATE_HZ) + 1;
  const timeline: TimelinePoint[] = [];
  for (let i = 0; i < count; i++) {
    const time = Math.round(i * step * 1000) / 1000;
    const sinceBeat = time % beatPeriod;
    const beat = sinceBeat < step;
    const envelope = Math.exp(-sinceBeat / (beatPeriod * 0.35));
    const swell = 0.5 + 0.5 * Math.sin((time / duration) * Math.PI * 4);
    timeline.push({
      time,
      beat,
      bass: clampBand(25 + 60 * envelope),
      mid: clampBand(30 + 35 * swell + 10 * envelope),
      high: clampBand(20 + 30 * (1 - swell) + 15 * envelope),
      volume: clampBand(35 + 40 * swell + 15 * envelope)
    });
  }
  // No sections: the timeline store falls back to fixed chunks. `label` names the show in the UI.
  void label;
  return {
    duration: Math.round(duration * 1000) / 1000,
    bpm: Math.round(safeBpm),
    timeline
  };
};

export const useAudioStore = defineStore('audio', {
  state: (): AudioState => ({
    audioFile: null,
    audioUrl: null,
    analysisResult: null,
    isAnalyzing: false,
    analysisError: null,
    analysisSource: null,
    analysisLabel: null
  }),

  getters: {
    hasAudio: (state) => state.audioFile !== null,
    hasAnalysis: (state) => state.analysisResult !== null,
    duration: (state) => state.analysisResult?.duration ?? 0,
    bpm: (state) => state.analysisResult?.bpm ?? 0,
    timeline: (state) => state.analysisResult?.timeline ?? [],
    /**
     * Identifies the loaded song for the Step 3 stale check. Built from the analysis only (never `audioFile.name` or
     * `analysisLabel`), so it is the same after upload, Save, Rename and reload.
     */
    songKey: (state) => songKeyFor(state.analysisResult)
  },

  actions: {
    setAudioFile(file: File) {
      this.revokeAudioUrl();
      this.audioFile = file;
      this.audioUrl = URL.createObjectURL(file);
      this.analysisResult = null;
      this.analysisError = null;
      this.analysisSource = null;
      this.analysisLabel = null;
    },

    /**
     * Attach an audio file for playback only. The current analysis (cached or synthetic) is kept,
     * so a loaded show never needs to be re-analyzed.
     */
    attachAudioFileOnly(file: File) {
      this.revokeAudioUrl();
      this.audioFile = file;
      this.audioUrl = URL.createObjectURL(file);
      this.analysisError = null;
    },

    setAnalysisResult(result: AudioAnalysisResult) {
      this.analysisResult = result;
      this.isAnalyzing = false;
      this.analysisError = null;
      this.analysisSource = 'analyzed';
    },

    /** Use a previously saved analysis without uploading or analyzing audio. */
    loadCachedShowAnalysis(result: AudioAnalysisResult, label?: string) {
      this.revokeAudioUrl();
      this.audioFile = null;
      this.audioUrl = null;
      this.analysisResult = result;
      this.isAnalyzing = false;
      this.analysisError = null;
      this.analysisSource = 'cached';
      this.analysisLabel = label ?? null;
    },

    createSyntheticAnalysis(durationSeconds: number, label: string, bpm = 120): AudioAnalysisResult {
      return createSyntheticAnalysis(durationSeconds, label, bpm);
    },

    /** Load a placeholder analysis for a show that has no cached analysis (HA or YAML import). */
    loadSyntheticAnalysis(durationSeconds: number, label: string, bpm = 120) {
      this.loadCachedShowAnalysis(createSyntheticAnalysis(durationSeconds, label, bpm), label);
      this.analysisSource = 'synthetic';
    },

    setAnalyzing(analyzing: boolean) {
      this.isAnalyzing = analyzing;
      if (analyzing) {
        this.analysisError = null;
      }
    },

    setAnalysisError(error: string) {
      this.analysisError = error;
      this.isAnalyzing = false;
    },

    revokeAudioUrl() {
      if (this.audioUrl) {
        URL.revokeObjectURL(this.audioUrl);
      }
    },

    clearAudio() {
      this.revokeAudioUrl();
      this.audioFile = null;
      this.audioUrl = null;
      this.analysisResult = null;
      this.isAnalyzing = false;
      this.analysisError = null;
      this.analysisSource = null;
      this.analysisLabel = null;
    }
  }
});
