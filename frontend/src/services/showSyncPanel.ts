/**
 * Model of the Step 3 "How reactive is this show?" panel (`components/ShowSyncPanel.vue`).
 *
 * Pure and deterministic (no Vue, no stores, no clock): the component gathers the show's cues, lights and the analysis,
 * this file decides what the panel says. The numbers come from `showSyncScore.ts` unchanged (its file header defines every
 * metric); this file only chooses the settings the app always uses and turns the result into plain-language rows.
 *
 * Settings: the score's defaults (window +/-60 ms, 100 seeded shuffles, no latency allowance, the analyzer's beat grid for
 * precision). These are the settings the Carol numbers in docs/delivery/reference-analysis.md were measured with, so the
 * panel and the `syncscore.run.ts` runner agree.
 *
 * HONESTY: the score is measured against the analyzer's onsets, on the SCHEDULED cue times. It does not see the real lights
 * (network and device latency, the exporter's grouping) and it rewards flashing on detected notes whether or not that looks
 * good. `SYNC_PANEL_CAPTION` says so, and the panel always shows it.
 *
 * MEMO: `syncPanelKey` is a string of everything the score reads (timeline hash, lights, onsets, sections, duration).
 * The component recomputes only when the key changes, so a repeated open, a stale-bar toggle or a hand edit that put a cue
 * back where it was cost nothing.
 */
import type { AudioAnalysisResult, Effect, Light, TransportType } from '../types/models';
import { isInShow } from './lightsInShow';
import { computeTimelineHash } from './planShow';
import type { ShowSection } from './songStructure';
import { beatTimesFromTimeline, describeBusiest, scoreShowSync, type SyncScoreResult } from './showSyncScore';
import { pianoKeysRigReason, pianoKeysRoles, type PianoKeysStageLight } from './visualConceptPianoKeys';
import { isConfidentPitch, pitchSectionStatus } from './visualConceptPianoKeys';
import { PIANO_KEYS_RHO_TARGET, scorePianoKeys } from './visualConceptMetrics';

export const SYNC_PANEL_TITLE = 'How reactive is this show?';

/** Always shown with the numbers. */
export const SYNC_PANEL_CAPTION =
  "Measured against the analyzer's onsets, on the scheduled cue times, not the real lights: network and device latency are not in it, and flashing on every detected note scores well whether or not it looks good. Use it to compare two versions of the same song, and judge the look in the preview.";

export type SyncPanelStatus = 'no-analysis' | 'no-lights' | 'no-cues' | 'no-onsets' | 'ready' | 'error';
export type SyncTone = 'good' | 'ok' | 'bad' | 'neutral';

export interface SyncPanelRow {
  id: 'lift' | 'dead-air' | 'burstiness' | 'calls' | 'concept';
  label: string;
  /** The headline number or phrase of the row. */
  value: string;
  /** One short line explaining it. */
  detail: string;
  tone: SyncTone;
  /** Extra lines (the calls row lists each transport). */
  lines?: string[];
}

export interface SyncPanelModel {
  status: SyncPanelStatus;
  /** What the key was built from; a model with the same key as the inputs is current. */
  key: string;
  /** 0-100, or null when there is nothing to score (no analysis, no cues, no onsets, error). */
  reactivity: number | null;
  tone: SyncTone;
  /** One plain sentence about the whole show; for a non-ready status, what is missing and what to do. */
  headline: string;
  /** The remaining plain-language lines (what to change). Empty unless ready. */
  notes: string[];
  rows: SyncPanelRow[];
  /** Cue count scored, for the small print. */
  cues: number;
  onsetsScored: number;
  /** Spatial (global) effects exist; the score reads only the per-light cues. */
  globalEffectsIgnored: number;
  error?: string;
}

export interface SyncPanelInput {
  /** The cues of the show after the in-show filter (`timelineStore.showEffects`). */
  cues: readonly Effect[];
  lights: readonly Light[];
  analysis: Pick<AudioAnalysisResult, 'duration' | 'timeline' | 'onsets'> | null | undefined;
  sections: readonly ShowSection[];
  globalEffectCount?: number;
  /**
   * The visual concept the show on screen was generated with (the last generation's setting). With `piano_keys`, or when the cues
   * carry concept cues, the panel adds a Piano keys row: pitch order (Spearman rho), key coverage and notes cued.
   */
  visualConcept?: 'off' | 'piano_keys';
}

// ---------- the key ----------

/**
 * Order-independent signature of the lights the score reads: show membership, transport and entity, and everything the Piano keys
 * row's strip order comes from (name, 3D and 2D placement, anchor, fixture type; read only when placement is set, which the key does
 * while the Piano keys row is on), so moving a strip in the 3D view recomputes that row instead of showing a stale order. A rename
 * does not change the base score.
 */
export function lightsSignature(
  lights: ReadonlyArray<Pick<Light, 'id' | 'type' | 'transportType' | 'inShow' | 'entityId'> & Partial<Pick<Light, 'name' | 'position' | 'position3d' | 'anchorId' | 'fixtureMeshType'>>>,
  placement = false
): string {
  const num = (v: number | undefined): string => (typeof v === 'number' && Number.isFinite(v) ? String(Math.round(v * 1000) / 1000) : '');
  return lights
    .map(l => {
      const p3 = l.position3d;
      const p2 = l.position;
      return [
        l.id, l.type, l.transportType ?? '', isInShow(l) ? 1 : 0, l.entityId,
        ...(placement ? [l.name ?? '', p3 ? `${num(p3.x)}/${num(p3.y)}/${num(p3.z)}` : '', p2 ? `${num(p2.x)}/${num(p2.y)}` : '', l.anchorId ?? '', l.fixtureMeshType ?? ''] : [])
      ].join('|');
    })
    .sort()
    .join(',');
}

/** Cheap signature of the analysis: duration, sizes and the first and last onset. Never reads every onset. */
export function analysisSignature(analysis: SyncPanelInput['analysis']): string {
  if (!analysis) return 'none';
  const o = analysis.onsets;
  const first = o && o.length > 0 ? o[0] : undefined;
  const last = o && o.length > 0 ? o[o.length - 1] : undefined;
  return `${analysis.duration}|${analysis.timeline.length}|${o ? o.length : -1}|${first ? `${first.time}/${first.strength}` : ''}|${last ? `${last.time}/${last.strength}` : ''}`;
}

/** The Piano keys row is part of the panel (and of the memo key): the generation chose the concept, or the cues are concept cues. */
const conceptActive = (input: Pick<SyncPanelInput, 'visualConcept' | 'cues'>): boolean =>
  input.visualConcept === 'piano_keys' || input.cues.some(c => c.parameters.visualConcept);

/**
 * Everything the score reads, as one string. The timeline part is the store's FNV-1a timeline hash (rounded to the
 * millisecond, parameters included), the same one that decides "hand edited" in Step 3.
 */
export function syncPanelKey(input: SyncPanelInput): string {
  const sections = input.sections.map(s => `${s.startTime}-${s.endTime}-${s.label ?? s.sectionType}`).join(';');
  return [
    computeTimelineHash(input.cues),
    input.cues.length,
    lightsSignature(input.lights, conceptActive(input)),
    analysisSignature(input.analysis),
    sections,
    input.globalEffectCount ?? 0,
    conceptActive(input) ? 'concept' : ''
  ].join('#');
}

// ---------- the model ----------

const pct = (v: number, digits = 0): string => `${(v * 100).toFixed(digits)}%`;
const points = (v: number): string => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(0)} points`;

export const TRANSPORT_LABELS: Record<TransportType, string> = {
  local_lan: 'Local network',
  cloud_iot: 'Cloud',
  relay_switch: 'Relay'
};

const empty = (status: SyncPanelStatus, key: string, headline: string, extra: Partial<SyncPanelModel> = {}): SyncPanelModel => ({
  status,
  key,
  reactivity: null,
  tone: 'neutral',
  headline,
  notes: [],
  rows: [],
  cues: 0,
  onsetsScored: 0,
  globalEffectsIgnored: 0,
  ...extra
});

const liftTone = (lift: number): SyncTone => (lift >= 0.1 ? 'good' : lift > 0.03 ? 'ok' : 'bad');
const deadTone = (share: number): SyncTone => (share <= 0.2 ? 'good' : share <= 0.35 ? 'ok' : 'bad');
const burstTone = (cv: number): SyncTone => (cv >= 0.8 ? 'good' : cv >= 0.5 ? 'ok' : 'bad');
export const reactivityTone = (v: number): SyncTone => (v >= 70 ? 'good' : v >= 40 ? 'ok' : 'bad');

/** The panel's rows from a score. Exported for the checks. */
export function rowsFromScore(r: SyncScoreResult, hasOnsets: boolean): SyncPanelRow[] {
  const rows: SyncPanelRow[] = [];

  rows.push(
    hasOnsets && r.counts.onsetsScored > 0
      ? {
          id: 'lift',
          label: 'Hit rate vs chance',
          value: points(r.hit.lift),
          detail: `${pct(r.hit.rate)} of the music's hits get a light change within ${Math.round(r.tolerance.toleranceSec * 1000)} ms; shifted by chance it would be ${pct(r.hit.baseline)}.`,
          tone: liftTone(r.hit.lift)
        }
      : { id: 'lift', label: 'Hit rate vs chance', value: 'n/a', detail: 'No onsets to compare against (none in the analysis, or all inside rests).', tone: 'neutral' }
  );

  rows.push({
    id: 'dead-air',
    label: 'Dead air',
    value: pct(r.gaps.darkGapShare, 1),
    detail:
      r.gaps.gapCount === 0
        ? 'No stretch of 0.4 s or more where no light changes.'
        : `Share of the song in stills of 0.4 s or more where no light changes; the longest is ${r.gaps.longestGapSec.toFixed(1)} s.`,
    tone: deadTone(r.gaps.darkGapShare)
  });

  rows.push({
    id: 'burstiness',
    label: 'Burstiness',
    value: r.burstiness.cv.toFixed(2),
    detail: '0 is a metronome (even pace); 1 or more is clusters and holds.',
    tone: r.counts.changes === 0 ? 'neutral' : burstTone(r.burstiness.cv)
  });

  const lines = r.transports.map(
    t =>
      `${TRANSPORT_LABELS[t.transport]}: ${t.callsPerSec.toFixed(1)} calls/s over ${t.lights} light${t.lights === 1 ? '' : 's'}; busiest light ${describeBusiest(t)}${t.over ? ' (over)' : ''}`
  );
  const over = r.transports.filter(t => t.over);
  const worst = r.transports.reduce<(typeof r.transports)[number] | undefined>(
    (best, t) => (!best || t.peakPerLightPerSec / t.ceilingPerLightPerSec > best.peakPerLightPerSec / best.ceilingPerLightPerSec ? t : best),
    undefined
  );
  rows.push({
    id: 'calls',
    label: 'Calls vs ceiling',
    value: worst ? describeBusiest(worst) : 'none',
    detail: worst
      ? over.length > 0
        ? `A light goes over its transport's ceiling (${over.map(t => TRANSPORT_LABELS[t.transport]).join(', ')}); every cue counts as one call, the exporter's grouping lowers the real count.`
        : `Busiest light on ${TRANSPORT_LABELS[worst.transport]}, against that transport's ceiling; every cue counts as one call (a worst case).`
      : 'No light calls.',
    tone: worst ? (over.length > 0 ? 'bad' : 'good') : 'neutral',
    lines
  });
  return rows;
}

const conceptTone = (rho: number | null, pass: boolean): SyncTone => (pass ? 'good' : rho !== null && rho >= PIANO_KEYS_RHO_TARGET ? 'ok' : 'bad');

/** How the planner played a section: by pitch when its notes carry a usable pitch, else by the band tilt (same rule as the planner). */
function sectionMode(onsets: ReadonlyArray<Parameters<typeof isConfidentPitch>[0] & { time: number }>, s: { startTime: number; endTime: number }): 'pitch' | 'tilt' {
  const notes = onsets.filter(o => o.time >= s.startTime && o.time < s.endTime).map(o => ({ confident: isConfidentPitch(o), pitchHz: o.pitchHz }));
  return pitchSectionStatus(notes).pitched ? 'pitch' : 'tilt';
}

/** The Piano keys row: how well the strips follow the notes' pitch (scheduled cues against the analyzer's pitch estimates). */
export function conceptRow(input: SyncPanelInput): SyncPanelRow | null {
  if (!conceptActive(input)) return null;
  const label = 'Piano keys';
  const roles = pianoKeysRoles(input.lights, input.lights);
  const stage: PianoKeysStageLight[] = roles.stage;
  if (stage.length < 2) return { id: 'concept', label, value: 'n/a', detail: pianoKeysRigReason(stage.length), tone: 'neutral' };
  const flashes = input.cues.filter(c => c.parameters.visualConcept && c.parameters.pulseFlash);
  if (flashes.length === 0) {
    return { id: 'concept', label, value: 'n/a', detail: 'No Piano keys notes in the show on screen. Regenerate with Piano keys chosen to play the keys.', tone: 'neutral' };
  }
  // coverage is read per section the concept played in
  const played = input.sections.filter(s => flashes.some(f => f.startTime >= s.startTime - 1e-6 && f.startTime < s.endTime));
  const onsets = input.analysis?.onsets ?? [];
  const m = scorePianoKeys({
    onsets,
    effects: input.cues,
    stageLightIds: stage.map(s => s.lightId),
    sections: played.map(s => ({ startTime: s.startTime, endTime: s.endTime, label: s.label ?? s.sectionType, mode: sectionMode(onsets, s) }))
  });
  const coverage = m.coverage.mean === null ? 'n/a' : `${Math.round(m.coverage.mean * 100)}%`;
  return {
    id: 'concept',
    label,
    value: m.rhoHeadline === null ? 'n/a' : `rho ${m.rhoHeadline.toFixed(2)}`,
    detail:
      `Pitch order on the ${m.pitchedSections} pitched section${m.pitchedSections === 1 ? '' : 's'}: higher notes should light strips further right (rho ${m.rhoHeadline === null ? 'n/a' : m.rhoHeadline.toFixed(2)}, target ${PIANO_KEYS_RHO_TARGET.toFixed(2)}). ` +
      (m.tiltSections > 0
        ? `${m.tiltSections} section${m.tiltSections === 1 ? ' follows' : 's follow'} the band tilt instead of the pitch and ${m.tiltSections === 1 ? 'is' : 'are'} left out of that number (whole show: rho ${m.rho === null ? 'n/a' : m.rho.toFixed(2)}). `
        : '') +
      `Key coverage ${coverage} of the ${m.registers} strips play per section (target ${Math.round(m.coverage.target * 100)}%). ` +
      `${m.cuedShare === null ? 'No confident notes' : `${Math.round(m.cuedShare * 100)}% of the confident notes got a flash`}. ` +
      "Scheduled cues against the analyzer's pitch estimates, not the real lights.",
    tone: conceptTone(m.rhoHeadline, m.pass),
    lines: [
      `Strips, low to high: ${stage.map(s => s.name).join(' < ')}`,
      `Notes: ${m.notes.confidentMatched} of ${m.notes.confident} confident notes cued, ${m.notes.flashes} flashes in the show`
    ]
  };
}

/**
 * Score the show and describe it. Never throws: a failure inside the score becomes `status: 'error'` with the message, so
 * the panel shows a message instead of breaking Step 3.
 */
export function buildSyncPanel(input: SyncPanelInput, knownKey?: string): SyncPanelModel {
  let key = knownKey ?? '';
  try {
    if (knownKey === undefined) key = syncPanelKey(input);
    const analysis = input.analysis;
    if (!analysis || !(analysis.duration > 0)) return empty('no-analysis', key, 'Analyze a song first: the score compares the lights with the song\'s onsets.');
    if (input.lights.every(l => !isInShow(l))) return empty('no-lights', key, 'No light is in the show (Step 2), so there is nothing to score.');
    if (input.cues.length === 0) return empty('no-cues', key, 'No cues yet. Generate the show to see how reactive it is.', { globalEffectsIgnored: input.globalEffectCount ?? 0 });

    const onsets = (analysis.onsets ?? []).map(o => ({ time: o.time, strength: o.strength }));
    const result = scoreShowSync({
      cues: input.cues,
      lights: input.lights,
      onsets,
      beats: beatTimesFromTimeline(analysis.timeline),
      duration: analysis.duration,
      sections: input.sections
    });
    const hasOnsets = onsets.length > 0 && result.counts.onsetsScored > 0;
    const concept = conceptRow(input);
    const base: Partial<SyncPanelModel> = {
      rows: concept ? [...rowsFromScore(result, hasOnsets), concept] : rowsFromScore(result, hasOnsets),
      cues: result.counts.cues,
      onsetsScored: result.counts.onsetsScored,
      globalEffectsIgnored: input.globalEffectCount ?? 0
    };
    if (!hasOnsets) {
      // without onsets the hit rate and its lift are 0 and the number would punish the show for missing data
      return empty(
        'no-onsets',
        key,
        onsets.length === 0
          ? 'This analysis has no onsets (an older analysis), so reactivity cannot be scored. Analyze the song again to get them. Dead air, burstiness and calls below still apply.'
          : 'Every onset falls inside a rest, so reactivity cannot be scored. Dead air, burstiness and calls below still apply.',
        base
      );
    }
    return {
      status: 'ready',
      key,
      reactivity: result.reactivity,
      tone: reactivityTone(result.reactivity),
      headline: result.verdicts[0] ?? `Reactivity ${result.reactivity}/100.`,
      notes: result.verdicts.slice(1),
      rows: base.rows ?? [],
      cues: result.counts.cues,
      onsetsScored: result.counts.onsetsScored,
      globalEffectsIgnored: input.globalEffectCount ?? 0
    };
  } catch (error) {
    return empty('error', key, 'The score could not be computed for this show.', { error: error instanceof Error ? error.message : String(error) });
  }
}
