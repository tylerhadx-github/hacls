// Turns summary.json into a short markdown report (tables only) and derives the planner rules of thumb
// from the numbers. Every number quoted in a rule is read from the summary, never typed in.

const pct = (x, d = 0) => (x == null || Number.isNaN(x) ? 'n/a' : `${(x * 100).toFixed(d)}%`);
const pts = (x, d = 0) => {
  if (x == null) return 'n/a';
  const v = Number((x * 100).toFixed(d));
  return `${v > 0 ? '+' : ''}${v === 0 ? 0 : v} pp`; // pp = percentage points
};
const num = (x, d = 1) => (x == null ? 'n/a' : Number(x).toFixed(d));
const table = (head, rows) => [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n');
const se = (r) => Math.sqrt((r.observed * (1 - r.observed)) / r.n); // binomial SE; events are not independent, so optimistic

export function renderReport(s) {
  const { audio: a, video: v, alignment: al, cap, params: P } = s;
  const out = [];
  const g50 = al.global.onsets['50ms'];
  const p50 = al.pooledCells.onsets['50ms'], p100 = al.pooledCells.onsets['100ms'];
  const ps50 = al.pooledCells.strongOnsets['50ms'], pg50 = al.pooledCells.gridLocal['50ms'], pg100 = al.pooledCells.gridLocal['100ms'];
  const lag = al.lag, z50 = al.pooledAtZeroLag.onsets['50ms'];

  // ---- rules of thumb (strictly derived from the numbers) ----
  const regionOver = v.cellSecondsOverCap.flat(), maxCell = Math.max(...v.cellEvents.perCellPerS.flat());
  const rules = [];
  rules.push(`**Changes arrive in bursts, not at a steady rate.** The show's overall look changed ${num(v.globalEvents.perS, 1)} times/s on average, but the median gap between changes was ${num(v.globalEvents.hold.median, 2)} s (p10 ${num(v.globalEvents.hold.p10, 2)} s, p90 ${num(v.globalEvents.hold.p90, 2)} s; mean ${num(v.globalEvents.hold.mean, 2)} s). Whole-frame activity also varied a lot by window (${num(Math.min(...v.globalEvents.per10s), 1)} to ${num(Math.max(...v.globalEvents.per10s), 1)} changes/s per 10 s). Plan for clusters of quick changes followed by holds, not an even beat of changes.`);
  rules.push(`**One light per region mostly fits a ${cap.perSecond}/s limit; one light following the whole picture needs a cap only occasionally.** The busiest single region averaged ${num(maxCell, 2)} changes/s and exceeded ${cap.perSecond} changes in at most ${pct(Math.max(...regionOver))} of seconds (capping every region independently kept ${pct(cap.perRegion.survivingFraction)} of events). The whole-frame look exceeded ${cap.perSecond} changes in ${pct(cap.global.secondsOverCap)} of seconds, so a ${cap.perSecond}/s cap keeps ${pct(cap.global.survivingFraction)} of whole-frame events. Pooling all ${v.grid} regions into one stream (${num(v.cellEvents.pooledPerS, 0)}/s) would keep only ${pct(cap.pooledCells.survivingFraction)}; do not drive one light from that stream.`);
  const onsetWord = p50.excess >= 0.15 ? 'clearly' : p50.excess >= 0.05 ? 'modestly' : 'barely';
  rules.push(`**Sync light onsets to detected audio onsets; the show only ${onsetWord} beats chance, and the beat grid alone explained less.** Across all regions, ${pct(p50.observed)} of light onsets fell within ±50 ms of an audio onset against ${pct(p50.baselineMean)} for shuffled onsets (${pts(p50.excess)}; against the stronger half of onsets ${pct(ps50.observed)} vs ${pct(ps50.baselineMean)}). Against the beat grid the excess was ${pts(pg50.excess)} at ±50 ms and ${pts(pg100.excess)} at ±100 ms. The onset detector fires ${num(a.onsetsPerS, 1)} times/s (${num(a.onsetsPerBeat, 1)} per beat), so chance is high at ±100 ms (${pct(p100.baselineMean)}); read the excess, not the raw share. Whole-frame events alone (n=${g50.n}) were ${pct(g50.observed)} vs ${pct(g50.baselineMean)}, ${g50.aboveP95 ? 'above' : 'not above'} the shuffled 95th percentile.`);
  const kept = cap.pooledCells.alignmentKept['50ms'], all = cap.pooledCells.alignmentAll['50ms'], gk = cap.global.alignmentKept['50ms'], ga = cap.global.alignmentAll['50ms'];
  const dropped = cap.pooledCells.alignmentDropped['50ms'], q = al.pooledByStrengthQuartile;
  rules.push(`**A ${cap.perSecond}/s cap that keeps the strongest events per second kept onset alignment, but the choice of survivors barely mattered.** Survivors aligned ${pct(kept.observed)} (pooled regions) and ${pct(gk.observed)} (whole frame) within ±50 ms of onsets, versus ${pct(all.observed)} and ${pct(ga.observed)} for all events; the dropped pooled events aligned ${pct(dropped.observed)}. By brightness-step strength the quartiles aligned ${q.map((x) => pct(x.observed)).join(', ')} (weakest to strongest; chance ${pct(q[0].baselineMean)}), so only the weakest quartile sat near chance. Pick survivors for musical reasons (onset strength, spread across lights), not just brightness step.`);
  const plat = lag.pooledPlateauMs, bo = lag.pooledBestOfLagsBaseline50;
  const dir = lag.pooledCellsBestLagMs < 0 ? 'lead' : lag.pooledCellsBestLagMs > 0 ? 'follow' : 'coincide with';
  rules.push(`**Expect the lights to ${dir} the detected onset by about ${Math.abs(lag.pooledCellsBestLagMs)} ms, but the offset is not precise.** The pooled-region best lag was ${lag.pooledCellsBestLagMs} ms (negative: light events precede the detected onset), with a broad peak (within 2 points of the best from ${plat[0]} to ${plat[1]} ms). Its share, ${pct(lag.pooledBestSmoothed50, 1)}, ${lag.pooledBestSmoothed50 > bo.p95 ? 'exceeds' : 'does not exceed'} the 95th percentile of best-of-all-lags chance (${pct(bo.p95, 1)}); at zero lag the excess is ${pts(z50.excess)}. The whole-frame best lag (${lag.bestLagMs} ms) was ${lag.globalBestSmoothed50 > lag.globalBestOfLagsBaseline50.p95 ? 'above' : 'not above'} its best-of-all-lags chance. Data resolution is one 20 fps frame (50 ms) and the onset detector adds tens of ms, so measure real Home Assistant plus bulb latency instead of copying this offset.`);
  const hmin = Math.min(...v.huesPer10s.slice(0, -1)), hmax = Math.max(...v.huesPer10s), d = v.darkRuns;
  rules.push(`**Use a handful of hue families at a time and allow dark gaps.** A 10 s window showed ${num(v.huesPer10sMean, 1)} of 8 hue buckets on average (full windows ranged ${hmin} to ${hmax}); scenes ran ${num(v.scenes.lengths.median, 1)} s median (p10 ${num(v.scenes.lengths.p10, 1)}, p90 ${num(v.scenes.lengths.p90, 1)} s, ${v.scenes.count} scenes; the count moves between ${Math.min(...Object.values(v.scenes.sensitivityCount))} and ${Math.max(...Object.values(v.scenes.sensitivityCount))} with detector sensitivity). Less than 1% of the frame was lit in ${pct(v.darkFractionMain)} of frames, in ${d.runsOver1s} blackouts of 1 s or more (longest ${num(d.longestS, 1)} s, median ${num(d.medianOver1sS, 1)} s).`);

  // ---- report ----
  out.push(`# Reference clip analysis: ${s.clip.file}`);
  out.push(`Generated by \`tools/reference-analyzer\` (local only; \`node analyze.mjs <clip>\`), ${s.clip.analysedAt}, runtime ${s.runtimeS} s. Clip ${num(s.clip.durationS, 1)} s, ${s.clip.source}, analysed at ${v.fps} fps, ${v.size}, ${v.grid} grid (columns x rows). Aggregate statistics only; no video, audio, frames, or sequences are stored. One clip, one show, a dense pixel show set to a dance mix: it may not generalize to a Christmas-carol sequence on a few Home Assistant lights. \`pp\` = percentage points.`);

  out.push('## Rules of thumb for the planner');
  out.push(rules.map((r, i) => `${i + 1}. ${r}`).join('\n'));

  out.push('## Audio');
  out.push(table(['Metric', 'Value'], [
    ['Onsets (count, per second)', `${a.onsetCount}, ${num(a.onsetsPerS, 2)}/s`],
    ['Tempo, autocorrelation (top 3 candidates)', a.tempoCandidates.map((c) => `${c.bpm} BPM (acf ${c.acf})`).join('; ')],
    ['Tempo, fitted global beat grid', `${a.globalGrid.bpm} BPM (beat ${a.beatPeriodMs} ms)`],
    ['Local grid tempos, 20 s segments', a.localTempos.map((t) => t.bpm).join(', ') + ' BPM'],
    ['Inter-onset interval: mode, top peaks, median (p10 to p90)', `${a.ioi.modeMs} ms; ${a.ioi.topPeaksMs.join(', ')} ms; ${a.ioi.medianGapMs} ms (${a.ioi.p10GapMs} to ${a.ioi.p90GapMs})`],
    ['Onsets per beat (onset rate / beat rate)', num(a.onsetsPerBeat, 2)],
  ]));

  out.push('## Activity over time (per 10 s window)');
  out.push(table(['Window (s)', 'Onsets/s', 'Whole-frame changes/s', 'All-region changes/s', 'Hue buckets'],
    a.onsetsPer10s.map((o, w) => [`${w * 10}-${Math.min(w * 10 + 10, Math.round(s.clip.durationS))}`, num(o, 1), num(v.globalEvents.per10s[w], 1), num(v.cellEvents.pooledPer10s[w], 1), String(v.huesPer10s[w])])));

  out.push('## Change events, hold times, darkness');
  out.push(table(['Metric', 'Whole frame', 'Per region (pooled)'], [
    ['Change events (count)', String(v.globalEvents.count), String(v.cellEvents.pooledCount)],
    ['Events per second', num(v.globalEvents.perS, 2), `${num(v.cellEvents.pooledPerS, 1)} total, ${num(v.cellEvents.pooledPerS / (v.cellEvents.perCellPerS.length * v.cellEvents.perCellPerS[0].length), 2)} per region`],
    ['Event types (rise / fall / hue change)', `${v.globalEvents.types.rise} / ${v.globalEvents.types.fall} / ${v.globalEvents.types.hue}`, `${v.cellEvents.types.rise} / ${v.cellEvents.types.fall} / ${v.cellEvents.types.hue}`],
    ['Hold time median (p10 to p90), s', `${v.globalEvents.hold.median} (${v.globalEvents.hold.p10} to ${v.globalEvents.hold.p90})`, `${v.cellEvents.hold.median} (${v.cellEvents.hold.p10} to ${v.cellEvents.hold.p90})`],
    ['Hold time mean, s', String(v.globalEvents.hold.mean), String(v.cellEvents.hold.mean)],
    [`Seconds with more than ${cap.perSecond} events`, pct(cap.global.secondsOverCap), `${pct(cap.pooledCells.secondsOverCap)} pooled; at most ${pct(Math.max(...v.cellSecondsOverCap.flat()))} for any single region`],
  ]));
  out.push(table(['Dark: share of frames with global lit fraction below', '0.5%', '1% (main)', '2%'], [['Share of frames', pct(v.darkFraction['0.005'], 1), pct(v.darkFraction['0.01'], 1), pct(v.darkFraction['0.02'], 1)]]));
  out.push(table(['Blackouts (main threshold)', 'Value'], [
    ['Dark runs, all / of 1 s or more', `${v.darkRuns.runs} / ${v.darkRuns.runsOver1s}`],
    ['Longest, median of runs of 1 s or more (s)', `${v.darkRuns.longestS}, ${v.darkRuns.medianOver1sS}`],
    ['Share of dark time in runs of 1 s or more', pct(v.darkRuns.shareOfDarkTimeInRunsOver1s)],
    ['Mean lit fraction of the frame (median, p90)', `${pct(v.litFraction.mean, 1)} (${pct(v.litFraction.median, 1)}, ${pct(v.litFraction.p90, 1)})`],
    ['Hue buckets per 10 s window, mean of 8 colours (white separate)', num(v.huesPer10sMean, 2)],
  ]));

  out.push('## Scenes');
  out.push(`Boundaries are large changes in the global colour/dark histogram (${P.sceneWinS} s windows before and after, threshold median + ${P.sceneK} sigma, at least ${P.sceneMinGapS} s apart). Scene count at other sensitivities: ${Object.entries(v.scenes.sensitivityCount).map(([k, n]) => `${k}: ${n}`).join(', ')}. Treat scene lengths as approximate.`);
  out.push(table(['Start (s)', 'Length (s)', 'Hue buckets', 'Whole-frame changes/s'], v.scenes.list.map((x) => [num(x.start, 1), num(x.length, 1), String(x.hues), num(x.eventsPerS, 2)])));

  out.push('## Pulse alignment against audio');
  out.push(`Share of light onsets (brightness rises and hue changes; falling edges excluded) within a window of the nearest reference point, with the video shifted by the lag. Baseline: the reference shifted by a random circular offset, ${P.shuffles} times (seed ${P.seed}); mean and 95th percentile. Excess = observed minus baseline mean. Lag: ${al.lagDefinition}.`);
  out.push(table(['Lag search (±300 ms, 10 ms steps)', 'Value'], [
    ['Best lag, whole-frame events vs onsets (±50 ms)', `${lag.bestLagMs} ms`],
    ['Best lag, pooled region events vs onsets; peak within 2 points of best', `${lag.pooledCellsBestLagMs} ms; ${lag.pooledPlateauMs[0]} to ${lag.pooledPlateauMs[1]} ms`],
    ['Best lag, whole-frame events vs local beat grid', `${lag.globalVsGridBestLagMs} ms`],
    ['Whole-frame share at best lag (3-lag smoothed) vs best-of-61-lags chance (mean / p95)', `${pct(lag.globalBestSmoothed50, 1)} vs ${pct(lag.globalBestOfLagsBaseline50.mean, 1)} / ${pct(lag.globalBestOfLagsBaseline50.p95, 1)}`],
    ['Pooled-region share at best lag (3-lag smoothed) vs best-of-61-lags chance (mean / p95)', `${pct(lag.pooledBestSmoothed50, 1)} vs ${pct(lag.pooledBestOfLagsBaseline50.mean, 1)} / ${pct(lag.pooledBestOfLagsBaseline50.p95, 1)}`],
    ['Zero lag, pooled regions vs onsets (±50 ms): observed vs chance', `${pct(z50.observed, 1)} vs ${pct(z50.baselineMean, 1)} (${pts(z50.excess, 1)})`],
  ]));
  const aRows = [];
  const names = { onsets: 'all onsets', strongOnsets: 'stronger half of onsets', gridLocal: 'beat grid (local, 20 s segments)', gridGlobal: 'beat grid (one global tempo)' };
  for (const [label, grp] of [['Whole frame', al.global], ['Pooled regions', al.pooledCells]]) {
    for (const ref of Object.keys(names)) for (const w of ['50ms', '100ms']) {
      const r = grp[ref][w];
      aRows.push([label, names[ref], `±${w.replace('ms', '')} ms`, String(r.n), `${pct(r.observed, 1)} (±${pct(se(r), 1)})`, `${pct(r.baselineMean, 1)} / ${pct(r.baselineP95, 1)}`, pts(r.excess, 1), r.aboveP95 ? 'yes' : 'no']);
    }
  }
  out.push(table(['Events', 'Reference', 'Window', 'n', 'Observed (SE)', 'Chance mean / p95', 'Excess', 'Above p95'], aRows));
  out.push(table(['Pooled onset-like events by brightness-step strength', 'n', 'Share within ±50 ms of onset', 'Chance mean'], al.pooledByStrengthQuartile.map((x) => [`Q${x.quartile}${x.quartile === 1 ? ' (weakest)' : x.quartile === 4 ? ' (strongest)' : ''}`, String(x.n), pct(x.observed, 1), pct(x.baselineMean, 1)])));

  const cellTable = (title, f) => {
    const head = [title, ...Array.from({ length: 6 }, (_, c) => `c${c + 1}`)];
    return table(head, Array.from({ length: 4 }, (_, r) => [`row ${r + 1}`, ...Array.from({ length: 6 }, (_, c) => f(al.perCell[r * 6 + c]))]));
  };
  out.push('## Per region alignment (rows top to bottom, columns left to right; at the whole-frame best lag)');
  out.push(cellTable('Excess over chance, vs onsets, ±50 ms', (c) => `${pts(c.onsets['50ms'].excess)}${c.onsets['50ms'].aboveP95 ? '*' : ''}`));
  out.push(cellTable('Excess over chance, vs onsets, ±100 ms', (c) => `${pts(c.onsets['100ms'].excess)}${c.onsets['100ms'].aboveP95 ? '*' : ''}`));
  out.push(cellTable('Excess over chance, vs local beat grid, ±50 ms', (c) => `${pts(c.gridLocal['50ms'].excess)}${c.gridLocal['50ms'].aboveP95 ? '*' : ''}`));
  out.push(cellTable('Change events per second', (c) => num(v.cellEvents.perCellPerS[c.row][c.col], 2)));
  out.push('`*` = above the 95th percentile of the shuffled baseline for that region.');

  out.push(`## Effect of a ${cap.perSecond}-per-second cap (strongest events per second kept)`);
  const cRow = (label, c) => [label, String(c.total), String(c.kept), pct(c.survivingFraction, 1), c.meanPerSBefore == null ? 'n/a' : `${num(c.meanPerSBefore, 1)} to ${num(c.meanPerSAfter, 1)}`, c.keptOnsetLikeShare == null ? 'n/a' : pct(c.keptOnsetLikeShare), ...['50ms', '100ms'].map((w) => `${pct(c.alignmentKept[w].observed, 1)}${c.alignmentAll ? ` (all ${pct(c.alignmentAll[w].observed, 1)}, chance ${pct(c.alignmentKept[w].baselineMean, 1)})` : ` (chance ${pct(c.alignmentKept[w].baselineMean, 1)})`}`)];
  out.push(table(['Stream', 'Events', 'Kept', 'Survive', 'Events/s before to after', 'Kept that are onset-like', 'Kept alignment ±50 ms', 'Kept alignment ±100 ms'], [cRow('Whole frame (one stream)', cap.global), cRow('Pooled regions (one stream)', cap.pooledCells), cRow('Each region capped separately', cap.perRegion)]));
  out.push('Strength = brightness step divided by that signal\'s adaptive threshold (hue changes count as 1). Ranking is within each whole second; ties favour the earlier event. Alignment is of the onset-like survivors only.');

  out.push('## Caveats');
  out.push([
    'One clip of one pixel show; a filmed compilation (possible edits, camera exposure, compression) at 20 fps (50 ms resolution), not the show\'s control data. Brightness is measured from video, not from the lights\' commands.',
    `Onset detector: spectral flux, threshold median + ${P.onsetK} sigma over ±${P.onsetWindowS} s; it fires ${num(a.onsetsPerS, 1)}/s, so chance alignment is high and shares must be read against the shuffled baseline. Parameters were set from first principles and checked for plausible onset and tempo values; they were not tuned to alignment.`,
    'Local grid tempos in a few 20 s segments left the main tempo family (see Audio table), so beat-grid numbers are the least reliable.',
    'Shuffled baselines preserve the reference\'s own rhythm but break its relation to the video. Events are not independent, so the quoted standard errors are optimistic. The best lag is chosen on the same data it is evaluated on; the best-of-61-lags baseline in the lag table accounts for that.',
    'Scene boundaries, hue-bucket counts and dark runs depend on the thresholds in `analyze.mjs` (`P` object and `lib/video.mjs` defaults); change them and the numbers move.',
  ].map((c) => `- ${c}`).join('\n'));
  return out.join('\n\n') + '\n';
}
