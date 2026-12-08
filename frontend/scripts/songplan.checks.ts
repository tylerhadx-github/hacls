/**
 * Song Plan: contiguous regions, energy tiers, peaks, deterministic summary.
 * Run with `yarn check:songplan`.
 */
import {
  annotateSectionsWithEnergy,
  buildSongPlan,
  detectEnergyPeaks,
  ensureContiguousSections,
  formatSongPlanSummary,
  tierFromNormalizedEnergy,
  toShowSections
} from '../src/services/songPlan';
import type { TimelinePoint } from '../src/types/models';
import type { ShowSection } from '../src/services/songStructure';

let passed = 0;
let failed = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) passed++;
  else {
    failed++;
    console.error(`FAIL ${name}${detail ? `: ${detail}` : ''}`);
  }
};

const STEP = 0.05;
const DURATION = 80;
const BPM = 120;

const timeline = (): TimelinePoint[] => {
  const points: TimelinePoint[] = [];
  for (let i = 0; i * STEP <= DURATION; i++) {
    const time = Math.round(i * STEP * 1000) / 1000;
    const loud = Math.floor(time / 20) % 2 === 1;
    const level = loud ? 90 : 30;
    points.push({
      time,
      beat: time % 0.5 < STEP,
      bass: level * 0.6,
      mid: level * 0.7,
      high: level * 0.4,
      volume: level
    });
  }
  return points;
};

const tl = timeline();

// Contiguous fill
const gappy: ShowSection[] = [
  { startTime: 5, endTime: 20, sectionType: 'verse' },
  { startTime: 18, endTime: 40, sectionType: 'chorus' },
  { startTime: 55, endTime: 70, sectionType: 'verse' }
];
const contiguous = ensureContiguousSections(gappy, DURATION);
check('contiguous starts at 0', contiguous[0]?.startTime === 0);
check('contiguous ends at duration', contiguous[contiguous.length - 1]?.endTime === DURATION);
check(
  'no overlaps',
  contiguous.every((s, i) => i === 0 || s.startTime >= contiguous[i - 1].endTime - 1e-9)
);

const plan = buildSongPlan({ timeline: tl, duration: DURATION, bpm: BPM, sections: gappy });
check('plan has 3+ sections', plan.sections.length >= 3, `got ${plan.sections.length}`);
check(
  'plan contiguous',
  plan.sections[0].startTime === 0 && plan.sections[plan.sections.length - 1].endTime === DURATION
);
check(
  'tiers assigned',
  plan.sections.every(s => s.energyTier === 'calm' || s.energyTier === 'groove' || s.energyTier === 'peak')
);
check('has energy peaks', plan.peaks.length > 0, `got ${plan.peaks.length}`);
check('tier helper', tierFromNormalizedEnergy(0.2) === 'calm' && tierFromNormalizedEnergy(0.9) === 'peak');

const annotated = annotateSectionsWithEnergy(tl, toShowSections(plan));
check('annotate length', annotated.length === plan.sections.length);

const summary = formatSongPlanSummary(plan, 'Advent');
check('summary non-empty', summary.length > 10);
check(
  'deterministic plan',
  JSON.stringify(buildSongPlan({ timeline: tl, duration: DURATION, bpm: BPM, sections: gappy })) ===
    JSON.stringify(plan)
);

const peaks = detectEnergyPeaks(tl, DURATION, [{ time: 41, strength: 90 }]);
check('onset can add hit peak', peaks.some(p => p.kind === 'hit' || p.kind === 'build' || p.kind === 'drop'));

console.log(`songplan checks: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
