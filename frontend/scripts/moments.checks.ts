/**
 * Moment Library + composer auto-moments. Run with `yarn check:moments`.
 */
import { suggestMoments, applyMoments, sanitizeMoments, formatMomentsSummary } from '../src/services/momentLibrary';
import { buildSongPlan } from '../src/services/songPlan';
import { composePlannedShow } from '../src/services/showComposer';
import { LightType, type Light, type TimelinePoint } from '../src/types/models';
import { COLOR_THEMES } from '../src/types/models';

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
    const level = loud ? 95 : 28;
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

const lights: Light[] = [
  {
    id: 'strip-1',
    name: 'Roof',
    entityId: 'light.roof',
    type: LightType.GoveeStrip,
    position: { x: 0, y: 0 },
    hasSegments: true,
    segmentCount: 24,
    supportedEffects: []
  },
  {
    id: 'strip-2',
    name: 'Eave',
    entityId: 'light.eave',
    type: LightType.GoveeStrip,
    position: { x: 40, y: 0 },
    hasSegments: true,
    segmentCount: 24,
    supportedEffects: []
  },
  {
    id: 'bulb-1',
    name: 'Porch',
    entityId: 'light.porch',
    type: LightType.LifxBulb,
    position: { x: 20, y: 40 },
    supportedEffects: ['effect_colorloop']
  },
  {
    id: 'plug-1',
    name: 'Tree',
    entityId: 'switch.tree',
    type: LightType.GeenioSocket,
    position: { x: 10, y: 60 },
    supportedEffects: []
  }
];

const tl = timeline();
const plan = buildSongPlan({ timeline: tl, duration: DURATION, bpm: BPM });
const moments = suggestMoments(plan, 1);
check('suggests moments', moments.length > 0, `got ${moments.length}`);
check(
  'deterministic suggest',
  JSON.stringify(suggestMoments(plan, 1)) === JSON.stringify(moments)
);

const sanitized = sanitizeMoments(moments, DURATION);
check('sanitize keeps accepted', sanitized.every(m => m.accepted));

let id = 0;
const applied = applyMoments({
  effects: [],
  lights,
  moments,
  palette: COLOR_THEMES.find(t => t.name === 'Advent')?.colors ?? [
    { r: 120, g: 40, b: 180 },
    { r: 220, g: 170, b: 40 }
  ],
  bpm: BPM,
  duration: DURATION,
  newId: () => `m${++id}`
});
check('applies cues', applied.report.cues > 0, `cues=${applied.report.cues}`);
check(
  'moment param set',
  applied.effects.every(e => typeof e.parameters.moment === 'string')
);
check('summary string', formatMomentsSummary(moments).length > 0);

const theme = COLOR_THEMES.find(t => t.name === 'Advent')!;
const composedOff = composePlannedShow(
  {
    lights,
    timeline: tl,
    sections: plan.sections,
    bpm: BPM,
    duration: DURATION,
    theme,
    density: 'sparse',
    premade: true,
    variation: 1,
    allowDeviceEffects: false,
    newId: () => `e${++id}`
  },
  { autoMoments: false }
);
const composedOn = composePlannedShow(
  {
    lights,
    timeline: tl,
    sections: plan.sections,
    bpm: BPM,
    duration: DURATION,
    theme,
    density: 'sparse',
    premade: true,
    variation: 1,
    allowDeviceEffects: false,
    newId: () => `e${++id}`
  },
  { autoMoments: true }
);
check('auto off has no moments', composedOff.moments.length === 0);
check('auto on has moments', composedOn.moments.length > 0);
check('show plan summary', composedOn.showPlanSummary.length > 10);
check(
  'more cues with moments',
  composedOn.effects.length >= composedOff.effects.length
);

console.log(`moments checks: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
