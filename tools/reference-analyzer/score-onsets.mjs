#!/usr/bin/env node
// Sync score of a stream of light-change times against audio onsets, in the same units as the designer's generated-show
// score (frontend/src/services/showSyncScore.ts; its header defines every metric). Local only: reads JSON files, no network.
//
//   node score-onsets.mjs <analyzer-json> [--changes <json>] [--stream whole|regions] [--tolerance-ms 60]
//                         [--latency-ms 0] [--lag-ms 0] [--no-beats] [--shuffles 100] [--seed 1] [--rests <json>] [--json <out.json>]
//
// <analyzer-json> is either
//   - the analyzer response the designer uses (POST /api/audio/analyze: {duration, onsets:[{time,strength}], timeline:[{time,beat}]}),
//     the "Carol-style" analysis; or
//   - the file `node analyze.mjs <clip> --export-times <file>` writes: {duration, onsets, beats, restBlocks, changes:{whole,regions}}.
// --changes <json> holds the measured light-change times: an array of seconds, {changes:[seconds | {time, kind}]}, or an
//   export file ({changes:{whole, regions}}, pick one with --stream, default whole). kind is rise | fall | colour | on | off
//   (no kind = a rise); falls are not judged against the music. Without --changes the changes come from <analyzer-json>.
// The onsets and the changes must describe the same audio: a clip's changes scored against another song's onsets mean nothing.
// --lag-ms: the video is this many ms later than the audio (negative: lights lead); a change at t is compared with the audio
//   at t - lag, the convention of lib/align.mjs. The reference clip's best lag was -50 ms.
// --no-beats (a flag, takes no value): precision against onsets only.
// --rests <json>: [{start,end}] (or [[start,end]]) rest blocks to ignore onsets in; an export file already has the clip's own.
// Bad options or unreadable files exit with code 2 and a message.
//
// Licence note: analyze only clips you obtained yourself, for private study. Never commit video, audio, sequences or
// the exported times files. This script reads numbers only.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { SCORE_USAGE, UsageError, parseScoreArgs } from './lib/args.mjs';
import { scoreChangeStream } from './lib/syncscore.mjs';

const fail = (message) => { console.error(`error: ${message}`); process.exit(2); };

function main() {
  let args;
  try { args = parseScoreArgs(process.argv.slice(2)); } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    console.error(`error: ${e.message}\n${SCORE_USAGE}`);
    process.exit(2);
  }
  const read = (p) => {
    try { return JSON.parse(readFileSync(resolve(p), 'utf8')); } catch (e) { return fail(`cannot read ${p}: ${e.message}`); }
  };
  const analysis = read(args.file);

  const duration = Number(analysis.duration ?? analysis.durationS);
  if (!(duration > 0)) fail('the analysis has no duration');
  const onsets = (analysis.onsets ?? []).map((o) => ({ time: Number(o.time ?? o.t), strength: Number(o.strength ?? o.flux ?? 1) }));
  if (onsets.length === 0) fail('the analysis has no onsets');
  let beats = analysis.beats;
  if (!beats && Array.isArray(analysis.timeline)) { // beat flags -> beat times, flags within 0.2 s are one beat (as beatTimesFromTimeline)
    beats = [];
    for (const p of analysis.timeline) if (p.beat && (beats.length === 0 || p.time - beats[beats.length - 1] > 0.2)) beats.push(p.time);
  }
  beats ??= [];
  if (args.noBeats) beats = [];

  const pickChanges = (src) => {
    const c = src && !Array.isArray(src) && src.changes !== undefined ? src.changes : src;
    const list = Array.isArray(c) ? c : c?.[args.stream];
    if (!Array.isArray(list)) return fail(`no change list found (looked for an array or changes.${args.stream})`);
    return list.map((e) => (typeof e === 'number' ? { time: e, kind: 'rise' } : { time: Number(e.time ?? e.t), kind: e.kind ?? e.type ?? 'rise' }));
  };
  const changesSrc = args.changes ? read(args.changes) : analysis;
  const lagSec = args.lagMs / 1000;
  const changes = pickChanges(changesSrc).map((c) => ({ ...c, time: c.time - lagSec }));
  if (changes.length === 0) fail('no light changes to score');

  const restsSrc = args.rests ? read(args.rests) : analysis.restBlocks ?? changesSrc.restBlocks ?? [];
  const restBlocks = restsSrc.map((r) => (Array.isArray(r) ? { start: r[0], end: r[1] } : { start: r.start, end: r.end }));

  const toleranceSec = args.toleranceMs / 1000, latencyAllowanceSec = args.latencyMs / 1000;
  const r = scoreChangeStream({
    changes, onsets, beats, duration, restBlocks, toleranceSec, latencyAllowanceSec, baselineShuffles: args.shuffles, seed: args.seed,
  });

  const pct = (v) => `${(v * 100).toFixed(1)}%`, pp = (v) => `${(v * 100).toFixed(1)} pp`;
  const win = `+/-${Math.round(toleranceSec * 1000)} ms${lagSec ? `, lag ${Math.round(lagSec * 1000)} ms` : ''}${latencyAllowanceSec > 0 ? ` (+${Math.round(latencyAllowanceSec * 1000)} ms latency allowance)` : ''}`;
  const lines = [
    `window ${win}; ${r.counts.changes} changes (${r.counts.onsetLikeChanges} onset-like) over ${duration.toFixed(1)} s; ${r.counts.onsetsScored}/${r.counts.onsets} onsets scored (${r.counts.onsetsIgnoredInRest} in ${r.counts.restBlocks} rest block(s)); ${beats.length} beats`,
    `hit rate   ${pct(r.hit.rate)} (unweighted ${pct(r.hit.unweightedRate)}), baseline ${pct(r.hit.baseline)}, lift ${pp(r.hit.lift)} (normalised ${r.hit.liftNorm.toFixed(2)})`,
    `precision  ${pct(r.precision.rate)}, baseline ${pct(r.precision.baseline)}, lift ${pp(r.precision.lift)} (normalised ${r.precision.liftNorm.toFixed(2)})`,
    `burstiness CV ${r.burstiness.cv.toFixed(2)} (${r.burstiness.moments} moments, ${r.burstiness.meanMomentsPerWindow.toFixed(2)} per 0.5 s)`,
    `dark gaps  ${r.gaps.darkGapPct.toFixed(1)}% of the song (${r.gaps.gapCount} gaps of 0.4 s or more, longest ${r.gaps.longestGapSec.toFixed(1)} s)`,
  ];
  console.log(lines.join('\n'));
  if (r.hit.baseline >= 0.9) console.log('note: chance alone hits 90% or more of the onsets at this window, so the hit rate says nothing about sync; use a shorter window.');
  if (restBlocks.length === 0) console.log('note: no rest blocks given; onsets in dark stretches count as misses.');
  if (args.json) writeFileSync(resolve(args.json), JSON.stringify(r, null, 1));
}

main();
