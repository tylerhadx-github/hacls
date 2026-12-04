#!/usr/bin/env node
// Local-only reference-clip analyzer.  Usage:
//   node analyze.mjs <clip.mp4> [--out out] [--doc path/to/report.md] [--shuffles 200] [--seed 1] [--cap 4] [--export-times times.json]
// Pipeline: audio onsets + tempo -> per-cell video features -> change events -> alignment vs shuffled baseline
// -> summary.json (+ markdown report). Only aggregate numbers are written; no frames, audio, or sequences,
// except with --export-times, which writes the clip's onset and change times (a derived sequence) for private local
// scoring by score-onsets.mjs. Keep that file under out/ (git-ignored) and never commit or share it.
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { probe, decodeAudio } from './lib/media.mjs';
import { spectralFlux, detectOnsets, beatGrids, ioiStats } from './lib/audio.mjs';
import { extractVideoFeatures, DEFAULT_VIDEO_PARAMS, DARK, HUE_NAMES } from './lib/video.mjs';
import { brightnessEvents, hueEvents, mergeEvents, onsetLike, holdTimes, sceneBoundaries, capPerSecond } from './lib/events.mjs';
import { makeShiftedRefs, share, lagCurve, bestLagIndex, baselineBestOfLags, alignRecord } from './lib/align.mjs';
import { mean, median, percentile, round } from './lib/stats.mjs';
import { renderReport } from './report.mjs';

// ---- arguments ----------------------------------------------------------------------------------
const argv = process.argv.slice(2);
const opt = (name, def) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : def; };
const clip = argv.find((a, i) => !a.startsWith('--') && !(i > 0 && argv[i - 1].startsWith('--')));
const USAGE = 'usage: node analyze.mjs <clip.mp4> [--out dir] [--doc report.md] [--shuffles 200] [--seed 1] [--cap 4] [--export-times times.json]';
if (!clip) { console.error(USAGE); process.exit(2); }
const outDir = resolve(opt('out', 'out')), docPath = opt('doc', null), exportTimes = opt('export-times', null);
if (argv.includes('--export-times') && (!exportTimes || exportTimes.startsWith('--'))) { console.error(`error: --export-times needs a file path\n${USAGE}`); process.exit(2); }
const SHUFFLES = Number(opt('shuffles', 200)), SEED = Number(opt('seed', 1)), CAP = Number(opt('cap', 4));
const T0 = performance.now(), log = (m) => console.error(`[${((performance.now() - T0) / 1000).toFixed(1)}s] ${m}`);

const P = {
  audioRate: 22050, fftSize: 1024, hop: 512, onsetK: 2.0, onsetWindowS: 1.0,
  video: DEFAULT_VIDEO_PARAMS,
  cellEventFloor: 0.01, globalEventFloor: 0.004, eventK: 4, eventWindowS: 2, hueHoldFrames: 2,
  darkLitFracs: [0.005, 0.01, 0.02], darkLitFracMain: 0.01, windowS: 10,
  lagRangeMs: 300, lagStepMs: 10, alignWindowsMs: [50, 100], shuffles: SHUFFLES, seed: SEED, capPerSecond: CAP,
  sceneWinS: 2, sceneK: 4, sceneMinGapS: 3, hueMinShare: 0.02,
};

// ---- audio --------------------------------------------------------------------------------------
const info = probe(clip);
log(`probe: ${info.width}x${info.height}, ${info.durationS.toFixed(1)} s`);
const pcm = await decodeAudio(clip, P.audioRate);
const flux = spectralFlux(pcm, P.audioRate, { fftSize: P.fftSize, hop: P.hop });
const durationS = Math.min(pcm.length / P.audioRate, info.durationS);
const onsets = detectOnsets(flux, { windowS: P.onsetWindowS, k: P.onsetK });
const grids = beatGrids(flux, durationS);
const ioi = ioiStats(onsets);
log(`audio: ${onsets.length} onsets, tempo candidates ${grids.tempoCandidates.map((c) => c.bpm.toFixed(1)).join('/')}`);

const winCount = Math.ceil(durationS / P.windowS);
const perWindow = (times) => Array.from({ length: winCount }, (_, w) => {
  const a = w * P.windowS, b = Math.min(durationS, a + P.windowS);
  return times.filter((t) => t >= a && t < b).length / (b - a);
});
const medFlux = median(onsets.map((o) => o.flux));
const refs = {
  onsets: Float64Array.from(onsets, (o) => o.t),
  strongOnsets: Float64Array.from(onsets.filter((o) => o.flux >= medFlux), (o) => o.t),
  gridLocal: Float64Array.from(grids.localGrids.flatMap((g) => g.beats)).sort(),
  gridGlobal: Float64Array.from(grids.globalGrid.beats),
};
const shifted = Object.fromEntries(Object.entries(refs).map(([k, r], i) => [k, makeShiftedRefs(r, durationS, P.shuffles, P.seed + i)]));
const audio = {
  onsetCount: onsets.length, onsetsPerS: onsets.length / durationS, onsetsPer10s: perWindow(refs.onsets).map((v) => round(v, 2)),
  ioi: Object.fromEntries(Object.entries(ioi).map(([k, v]) => [k, Array.isArray(v) ? v.map((x) => round(x, 0)) : round(v, 0)])),
  tempoCandidates: grids.tempoCandidates.map((c) => ({ bpm: round(c.bpm, 1), acf: round(c.acf, 3) })),
  globalGrid: { bpm: round(grids.globalGrid.bpm, 2), meanStrength: round(grids.globalGrid.score, 4) },
  localTempos: grids.localGrids.map((g) => ({ t0: g.t0, t1: round(g.t1, 1), bpm: round(g.bpm, 1) })),
  beatsPerS: { local: refs.gridLocal.length / durationS, global: refs.gridGlobal.length / durationS },
  beatPeriodMs: round(60000 / grids.globalGrid.bpm, 0),
  onsetsPerBeat: round(onsets.length / durationS / (grids.globalGrid.bpm / 60), 2),
};

// ---- video features + events --------------------------------------------------------------------
const V = await extractVideoFeatures(clip, info, P.video);
log(`video: ${V.frames} frames at ${V.fps} fps, ${V.width}x${V.height}`);
const fps = V.fps, cells = V.cells, D = Math.min(durationS, V.frames / fps);

const col = (arr, c) => Float64Array.from({ length: V.frames }, (_, f) => arr[f * cells + c]);
const evOpt = { k: P.eventK, windowS: P.eventWindowS };
const cellEvents = Array.from({ length: cells }, (_, c) => mergeEvents([
  ...brightnessEvents(col(V.luma, c), fps, { floor: P.cellEventFloor, ...evOpt }),
  ...hueEvents(col(V.hue, c), fps, { hold: P.hueHoldFrames }),
]));
const gDom = Uint8Array.from({ length: V.frames }, (_, f) => {
  if (V.gLit[f] < 0.005) return DARK;
  let best = 0;
  for (let k = 1; k < 9; k++) if (V.gHist[f * 10 + k] > V.gHist[f * 10 + best]) best = k;
  return best;
});
const globalEvents = mergeEvents([
  ...brightnessEvents(V.gLuma, fps, { floor: P.globalEventFloor, ...evOpt }),
  ...hueEvents(gDom, fps, { hold: P.hueHoldFrames }),
]);
const pooledEvents = cellEvents.flat().sort((a, b) => a.t - b.t);
const T = (events) => Float64Array.from(events, (e) => e.t);
log(`events: global ${globalEvents.length}, cells pooled ${pooledEvents.length}`);

// ---- change-rate, hold-time, dark, hue statistics ----------------------------------------------
const holdSummary = (h) => ({ n: h.length, mean: round(mean(h), 3), median: round(median(h), 3), p10: round(percentile(h, 10), 3), p90: round(percentile(h, 90), 3) });
const typeCounts = (ev) => ({ rise: ev.filter((e) => e.type === 'rise').length, fall: ev.filter((e) => e.type === 'fall').length, hue: ev.filter((e) => e.type === 'hue').length });
const cellHold = cellEvents.map((ev) => holdTimes(ev));
const grid2d = (f) => Array.from({ length: V.rows }, (_, r) => Array.from({ length: V.cols }, (_, c) => f(r * V.cols + c)));

const darkFraction = Object.fromEntries(P.darkLitFracs.map((th) => [th, round(V.gLit.filter((v) => v < th).length / V.frames, 4)]));
function hueCount(f0, f1) {
  const counts = new Float64Array(9);
  let nonDark = 0;
  for (let f = f0; f < f1; f++) for (let c = 0; c < cells; c++) { const h = V.hue[f * cells + c]; if (h !== DARK) { counts[h]++; nonDark++; } }
  const present = [];
  for (let k = 0; k < 9; k++) if (nonDark && counts[k] / nonDark >= P.hueMinShare) present.push(k);
  return { colours: present.filter((k) => k < 8).length, white: present.includes(8), names: present.map((k) => (k < 8 ? HUE_NAMES[k] : 'white')) };
}
const winFrames = P.windowS * fps;
const huesPerWindow = Array.from({ length: winCount }, (_, w) => hueCount(w * winFrames, Math.min(V.frames, (w + 1) * winFrames)));

const sceneAt = (k) => sceneBoundaries(V.gHist, V.frames, fps, { winS: P.sceneWinS, k, minGapS: P.sceneMinGapS });
const sc = sceneAt(P.sceneK);
const edges = [0, ...sc.boundaries, D];
const scenes = edges.slice(0, -1).map((a, i) => {
  const b = edges[i + 1], ev = globalEvents.filter((e) => e.t >= a && e.t < b);
  return { start: round(a, 1), length: round(b - a, 1), hues: hueCount(Math.round(a * fps), Math.round(b * fps)).colours, eventsPerS: round(ev.length / (b - a), 2) };
});
const sceneLens = scenes.map((s) => s.length);

const video = {
  fps, frames: V.frames, grid: `${V.cols}x${V.rows}`, size: `${V.width}x${V.height}`,
  globalEvents: { count: globalEvents.length, perS: round(globalEvents.length / D, 2), types: typeCounts(globalEvents), per10s: perWindow(T(globalEvents)).map((v) => round(v, 2)), hold: holdSummary(holdTimes(globalEvents)), },
  cellEvents: {
    pooledCount: pooledEvents.length, pooledPerS: round(pooledEvents.length / D, 2), types: typeCounts(pooledEvents),
    perCellPerS: grid2d((c) => round(cellEvents[c].length / D, 2)), meanHoldS: grid2d((c) => round(mean(cellHold[c]), 2)),
    hold: holdSummary(cellHold.flat()), pooledPer10s: perWindow(T(pooledEvents)).map((v) => round(v, 1)),
  },
  darkFraction, darkFractionMain: darkFraction[P.darkLitFracMain], darkRuns: darkRuns(),
  cellSecondsOverCap: grid2d((c) => round(secondsOver(cellEvents[c]), 3)),
  litFraction: { mean: round(mean(V.gLit), 4), median: round(median(V.gLit), 4), p90: round(percentile(V.gLit, 90), 4) },
  huesPer10s: huesPerWindow.map((h) => h.colours), huesPer10sWithWhite: huesPerWindow.map((h) => h.colours + (h.white ? 1 : 0)),
  huesPer10sMean: round(mean(huesPerWindow.map((h) => h.colours)), 2),
  scenes: {
    count: scenes.length, boundaryThreshold: round(sc.threshold, 4), lengths: { median: round(median(sceneLens), 1), p10: round(percentile(sceneLens, 10), 1), p90: round(percentile(sceneLens, 90), 1) },
    sensitivityCount: Object.fromEntries([2, 3, 4, 6, 8].map((k) => [`k=${k}`, sceneAt(k).boundaries.length + 1])), list: scenes,
  },
};
function secondsOver(ev) { // fraction of whole seconds in which more than CAP events occur
  const bins = new Map();
  for (const e of ev) bins.set(Math.floor(e.t), (bins.get(Math.floor(e.t)) ?? 0) + 1);
  return [...bins.values()].filter((n) => n > CAP).length / Math.ceil(D);
}
function darkRuns() { // runs of frames with global lit fraction below the main dark threshold
  const runs = [];
  for (let f = 0, start = -1; f <= V.frames; f++) {
    const dark = f < V.frames && V.gLit[f] < P.darkLitFracMain;
    if (dark && start < 0) start = f;
    if (!dark && start >= 0) { runs.push((f - start) / fps); start = -1; }
  }
  const long = runs.filter((r) => r >= 1);
  return { runs: runs.length, runsOver1s: long.length, longestS: round(Math.max(0, ...runs), 1), medianOver1sS: round(median(long), 1), shareOfDarkTimeInRunsOver1s: round(long.reduce((a, b) => a + b, 0) / Math.max(1e-9, runs.reduce((a, b) => a + b, 0)), 3) };
}

// ---- alignment ----------------------------------------------------------------------------------
const lags = Array.from({ length: (2 * P.lagRangeMs) / P.lagStepMs + 1 }, (_, i) => (-P.lagRangeMs + i * P.lagStepMs) / 1000);
const W = P.alignWindowsMs.map((m) => m / 1000);
const gOn = T(onsetLike(globalEvents)), pOn = T(onsetLike(pooledEvents));
const sm3 = (curve, i) => mean(curve.slice(Math.max(0, i - 1), i + 2));

// Contiguous lag range around the best lag whose share is within 2 points of the peak (how sharp the lag peak is).
const plateau = (curve, i) => {
  let lo = i, hi = i;
  while (lo > 0 && curve[lo - 1] >= curve[i] - 0.02) lo--;
  while (hi < curve.length - 1 && curve[hi + 1] >= curve[i] - 0.02) hi++;
  return [Math.round(lags[lo] * 1000), Math.round(lags[hi] * 1000)];
};
const gCurve50 = lagCurve(gOn, refs.onsets, lags, W[0]);
const bi = bestLagIndex(gCurve50, lags), bestLag = lags[bi];
const pCurve50 = lagCurve(pOn, refs.onsets, lags, W[0]);
const piIdx = bestLagIndex(pCurve50, lags);
const gridCurve50 = lagCurve(gOn, refs.gridLocal, lags, W[0]);
const lagInfo = {
  bestLagMs: Math.round(bestLag * 1000), pooledCellsBestLagMs: Math.round(lags[piIdx] * 1000),
  globalVsGridBestLagMs: Math.round(lags[bestLagIndex(gridCurve50, lags)] * 1000),
  globalBestSmoothed50: round(sm3(gCurve50, bi), 4),
  globalBestOfLagsBaseline50: baselineBestOfLags(gOn, shifted.onsets, lags, W[0]),
  pooledBestSmoothed50: round(sm3(pCurve50, piIdx), 4), pooledPlateauMs: plateau(pCurve50, piIdx),
  pooledBestOfLagsBaseline50: baselineBestOfLags(pOn, shifted.onsets, lags, W[0]),
  curveGlobal50: gCurve50.map((v) => round(v, 3)), curvePooledCells50: pCurve50.map((v) => round(v, 3)),
  curveGlobal100: lagCurve(gOn, refs.onsets, lags, W[1]).map((v) => round(v, 3)), lagsMs: lags.map((l) => Math.round(l * 1000)),
};
const sweep = (times, refNames, lag) => Object.fromEntries(refNames.map((r) => [r, Object.fromEntries(W.map((w) => [`${Math.round(w * 1000)}ms`, alignRecord(times, refs[r], shifted[r], lag, w)]))]));
const ALL_REFS = Object.keys(refs);
log('alignment: global + pooled');
const alignment = {
  lag: lagInfo, lagDefinition: 'positive lag = video later than audio; event at t compared with reference at t - lag',
  global: sweep(gOn, ALL_REFS, bestLag), globalAtZeroLag: sweep(gOn, ['onsets'], 0), pooledAtZeroLag: sweep(pOn, ['onsets'], 0), pooledCells: sweep(pOn, ALL_REFS, bestLag),
  perCell: [],
  // Pooled onset-like events split into strength quartiles (Q1 weakest): does a bigger brightness step align better?
  pooledByStrengthQuartile: [0, 1, 2, 3].map((q) => {
    const s = onsetLike(pooledEvents).sort((a, b) => a.strength - b.strength);
    const part = s.slice(Math.floor((q * s.length) / 4), Math.floor(((q + 1) * s.length) / 4));
    return { quartile: q + 1, ...alignRecord(T(part), refs.onsets, shifted.onsets, bestLag, W[0]) };
  }),
};
log('alignment: per cell');
for (let c = 0; c < cells; c++) {
  const on = T(onsetLike(cellEvents[c]));
  alignment.perCell.push({ row: Math.floor(c / V.cols), col: c % V.cols, events: cellEvents[c].length, onsetLike: on.length, ...sweep(on, ['onsets', 'gridLocal'], bestLag) });
}

// ---- 4-per-second cap ---------------------------------------------------------------------------
function capReport(events) {
  const { kept, dropped } = capPerSecond(events, CAP);
  const rec = (list) => Object.fromEntries(W.map((w) => [`${Math.round(w * 1000)}ms`, alignRecord(T(onsetLike(list)), refs.onsets, shifted.onsets, bestLag, w)]));
  const bins = new Map();
  for (const e of events) bins.set(Math.floor(e.t), (bins.get(Math.floor(e.t)) ?? 0) + 1);
  return {
    total: events.length, kept: kept.length, survivingFraction: round(kept.length / events.length, 4),
    secondsOverCap: round([...bins.values()].filter((n) => n > CAP).length / Math.ceil(D), 3),
    meanPerSBefore: round(events.length / D, 2), meanPerSAfter: round(kept.length / D, 2),
    keptTypes: typeCounts(kept), keptOnsetLikeShare: round(onsetLike(kept).length / kept.length, 3),
    alignmentAll: rec(events), alignmentKept: rec(kept), alignmentDropped: rec(dropped),
  };
}
const cap = { perSecond: CAP, global: capReport(globalEvents), pooledCells: capReport(pooledEvents) };
// Each region capped independently (one light per region): fraction of all region events that survive.
const perRegionKept = cellEvents.flatMap((ev) => capPerSecond(ev, CAP).kept);
cap.perRegion = {
  total: pooledEvents.length, kept: perRegionKept.length, survivingFraction: round(perRegionKept.length / pooledEvents.length, 4),
  alignmentKept: Object.fromEntries(W.map((w) => [`${Math.round(w * 1000)}ms`, alignRecord(T(onsetLike(perRegionKept)), refs.onsets, shifted.onsets, bestLag, w)])),
};

// ---- output -------------------------------------------------------------------------------------
const summary = {
  clip: { file: basename(clip), durationS: round(D, 1), source: `${info.width}x${info.height}`, analysedAt: new Date().toISOString().slice(0, 10) },
  params: P, audio, video, alignment, cap, runtimeS: 0,
};
summary.runtimeS = round((performance.now() - T0) / 1000, 1);
mkdirSync(outDir, { recursive: true });
writeFileSync(resolve(outDir, 'summary.json'), JSON.stringify(summary, null, 1));
const md = renderReport(summary);
writeFileSync(resolve(outDir, 'report.md'), md);
if (docPath) { mkdirSync(dirname(resolve(docPath)), { recursive: true }); writeFileSync(resolve(docPath), md); }
if (exportTimes) { // local input for score-onsets.mjs (event and onset times of this clip; keep it under out/, never commit it)
  const maxFlux = onsets.length ? Math.max(...onsets.map((o) => o.flux)) : 1, kind = (e) => (e.type === 'hue' ? 'colour' : e.type);
  const dark = []; // stretches of at least 1.5 s with the whole frame dark: the clip's rest blocks
  for (let f = 0, s = -1; f <= V.frames; f++) {
    const isDark = f < V.frames && V.gLit[f] < P.darkLitFracMain;
    if (isDark && s < 0) s = f;
    if (!isDark && s >= 0) { if ((f - s) / fps >= 1.5) dark.push({ start: s / fps, end: f / fps }); s = -1; }
  }
  const stream = (ev) => ev.map((e) => ({ time: round(e.t, 3), kind: kind(e) }));
  mkdirSync(dirname(resolve(exportTimes)), { recursive: true });
  writeFileSync(resolve(exportTimes), JSON.stringify({
    clip: basename(clip), duration: round(D, 3), fps,
    onsets: onsets.map((o) => ({ time: round(o.t, 3), strength: round((o.flux / (maxFlux || 1)) * 100, 1) })),
    beats: Array.from(refs.gridLocal, (b) => round(b, 3)), restBlocks: dark,
    changes: { whole: stream(globalEvents), regions: stream(pooledEvents) },
  }));
  log(`wrote times to ${resolve(exportTimes)}`);
}
log(`done; wrote ${resolve(outDir, 'summary.json')}${docPath ? ` and ${resolve(docPath)}` : ''}`);
