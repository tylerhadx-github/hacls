/**
 * Moment Library — named house-level accent moves (the missing "VFX" for HA entity shows).
 * Moments are sparse Accent-track events composed onto Base+Motion cues.
 */
import type { Effect, Light } from '../types/models';
import { EffectType, getLatencyClass, getTransportType, LightType } from '../types/models';
import { classifyLights } from './lightRoles';
import { beatGrid } from './songStructure';
import type { EnergyPeak, EnergyTier, SongPlan, SongPlanSection } from './songPlan';

export type MomentKind =
  | 'chorus_hit'
  | 'build_2bars'
  | 'blackout_bar'
  | 'ripple_lr'
  | 'white_flash_downbeat'
  | 'plug_energy_hit';

export const MOMENT_KINDS: readonly MomentKind[] = [
  'chorus_hit',
  'build_2bars',
  'blackout_bar',
  'ripple_lr',
  'white_flash_downbeat',
  'plug_energy_hit'
] as const;

export const MOMENT_LABELS: Record<MomentKind, string> = {
  chorus_hit: 'Chorus hit',
  build_2bars: 'Build (2 bars)',
  blackout_bar: 'Blackout bar',
  ripple_lr: 'Ripple left→right',
  white_flash_downbeat: 'White downbeat',
  plug_energy_hit: 'Plug energy hit'
};

export interface ShowMoment {
  id: string;
  kind: MomentKind;
  startTime: number;
  endTime: number;
  /** User accepted (or auto-accepted on generate). */
  accepted: boolean;
  source: 'auto' | 'user';
}

export interface MomentReport {
  suggested: number;
  applied: number;
  kinds: MomentKind[];
  cues: number;
}

export type RGB = { r: number; g: number; b: number };

const WHITE: RGB = { r: 255, g: 245, b: 230 };
const DARK: RGB = { r: 0, g: 0, b: 0 };

const round3 = (v: number): number => Math.round(v * 1000) / 1000;
const BEATS_PER_BAR = 4;
const MAX_AUTO_MOMENTS = 12;

const isMomentKind = (value: unknown): value is MomentKind =>
  typeof value === 'string' && (MOMENT_KINDS as readonly string[]).includes(value);

export function sanitizeMoments(value: unknown, duration: number): ShowMoment[] {
  if (!Array.isArray(value) || !(duration > 0)) return [];
  const out: ShowMoment[] = [];
  const seen = new Set<string>();
  for (const item of value.slice(0, 40)) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as Record<string, unknown>;
    if (!isMomentKind(raw.kind)) continue;
    if (typeof raw.startTime !== 'number' || typeof raw.endTime !== 'number') continue;
    if (!Number.isFinite(raw.startTime) || !Number.isFinite(raw.endTime)) continue;
    const startTime = Math.max(0, Math.min(duration, raw.startTime));
    const endTime = Math.max(0, Math.min(duration, raw.endTime));
    if (endTime - startTime < 0.05) continue;
    const id =
      typeof raw.id === 'string' && raw.id.trim()
        ? raw.id.trim().slice(0, 80)
        : `${raw.kind}@${round3(startTime)}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      kind: raw.kind,
      startTime: round3(startTime),
      endTime: round3(endTime),
      accepted: raw.accepted !== false,
      source: raw.source === 'user' ? 'user' : 'auto'
    });
  }
  return out.sort((a, b) => a.startTime - b.startTime || a.endTime - b.endTime);
}

const beatLen = (bpm: number): number => 60 / (bpm > 0 ? bpm : 120);

const sectionAt = (sections: readonly SongPlanSection[], time: number): SongPlanSection | undefined =>
  sections.find(s => time >= s.startTime && time < s.endTime);

const paletteColor = (palette: readonly RGB[], index: number): RGB =>
  palette.length > 0 ? palette[((index % palette.length) + palette.length) % palette.length] : WHITE;

/**
 * Suggest Big Moments from the Song Plan energy arc (and chorus labels).
 * Deterministic: same plan → same suggestions.
 */
export function suggestMoments(plan: SongPlan, variation = 1): ShowMoment[] {
  const bar = beatLen(plan.bpm) * BEATS_PER_BAR;
  const moments: ShowMoment[] = [];
  const shift = Math.max(0, Math.min(2, Math.round(variation) - 1));

  const push = (kind: MomentKind, start: number, durationSec: number) => {
    if (moments.length >= MAX_AUTO_MOMENTS) return;
    const startTime = round3(Math.max(0, Math.min(plan.duration - 0.1, start)));
    const endTime = round3(Math.min(plan.duration, startTime + Math.max(0.15, durationSec)));
    const id = `${kind}@${startTime}`;
    if (moments.some(m => m.id === id || (m.kind === kind && Math.abs(m.startTime - startTime) < bar * 0.5))) return;
    moments.push({ id, kind, startTime, endTime, accepted: true, source: 'auto' });
  };

  // Chorus sections → chorus_hit on entry (+ optional white flash).
  plan.sections.forEach((section, index) => {
    const isChorus = section.sectionType === 'chorus' || /^chorus/i.test(section.label ?? '');
    if (!isChorus && section.energyTier !== 'peak') return;
    if (isChorus || section.energyTier === 'peak') {
      push('chorus_hit', section.startTime, Math.min(bar, section.endTime - section.startTime));
      if ((index + shift) % 2 === 0) {
        push('white_flash_downbeat', section.startTime, beatLen(plan.bpm));
      }
    }
  });

  // Builds from peaks and before peak sections.
  for (const peak of plan.peaks) {
    if (peak.kind === 'build' || (peak.kind === 'hit' && peak.strength >= 0.8)) {
      push('build_2bars', Math.max(0, peak.time - bar * 2), bar * 2);
    }
    if (peak.kind === 'drop' && peak.strength >= 0.35) {
      push('blackout_bar', peak.time, bar);
    }
  }

  // Groove sections get a ripple; peak sections get plug energy.
  plan.sections.forEach((section, index) => {
    if (section.energyTier === 'groove' && section.endTime - section.startTime >= bar) {
      const t = section.startTime + ((index + shift) % 2) * bar;
      push('ripple_lr', t, Math.min(bar * 2, section.endTime - t));
    }
    if (section.energyTier === 'peak') {
      push('plug_energy_hit', section.startTime, Math.min(bar, section.endTime - section.startTime));
    }
  });

  return moments.sort((a, b) => a.startTime - b.startTime).slice(0, MAX_AUTO_MOMENTS);
}

export interface ApplyMomentsInput {
  effects: Effect[];
  lights: readonly Light[];
  moments: readonly ShowMoment[];
  palette: readonly RGB[];
  bpm: number;
  duration: number;
  timelineBeatTimes?: readonly number[];
  newId: () => string;
}

const fastLocalColor = (light: Light): boolean =>
  getTransportType(light) === 'local_lan' &&
  light.type !== LightType.GeenioSocket &&
  getLatencyClass(light) !== 'slow';

const isPlug = (light: Light): boolean =>
  light.type === LightType.GeenioSocket || getTransportType(light) === 'relay_switch';

/**
 * Splice accepted Moments onto the cue list as Accent-track flashes.
 * Does not remove Base/Motion resting colours outside the moment window; inserts short overlays.
 */
export function applyMoments(input: ApplyMomentsInput): { effects: Effect[]; report: MomentReport } {
  const accepted = input.moments.filter(m => m.accepted);
  const report: MomentReport = {
    suggested: input.moments.length,
    applied: 0,
    kinds: [],
    cues: 0
  };
  if (accepted.length === 0 || input.lights.length === 0) {
    return { effects: input.effects, report };
  }

  const roles = classifyLights([...input.lights]);
  const strips = roles.filter(r => r.capability === 'strip').sort((a, b) => a.order - b.order);
  const bulbs = roles.filter(r => r.capability === 'color' && fastLocalColor(r.light)).sort((a, b) => a.order - b.order);
  const plugs = roles.filter(r => isPlug(r.light)).sort((a, b) => a.order - b.order);
  const colorA = paletteColor(input.palette, 0);
  const colorB = paletteColor(input.palette, 1);

  const extra: Effect[] = [];
  const pushColor = (lightId: string, start: number, end: number, color: RGB, brightness: number, kind: MomentKind) => {
    extra.push({
      id: input.newId(),
      lightId,
      startTime: round3(start),
      endTime: round3(Math.max(end, start + 0.08)),
      type: EffectType.Color,
      parameters: {
        color,
        brightness,
        moment: kind,
        pulseFlash: brightness >= 90
      }
    });
  };
  const pushOnOff = (lightId: string, start: number, end: number, on: boolean, kind: MomentKind) => {
    extra.push({
      id: input.newId(),
      lightId,
      startTime: round3(start),
      endTime: round3(Math.max(end, start + 0.08)),
      type: EffectType.OnOff,
      parameters: { state: on, moment: kind }
    });
  };

  const beatStep = beatLen(input.bpm);

  for (const moment of accepted) {
    report.applied += 1;
    if (!report.kinds.includes(moment.kind)) report.kinds.push(moment.kind);
    const start = moment.startTime;
    const end = moment.endTime;

    switch (moment.kind) {
      case 'chorus_hit': {
        const targets = [...strips, ...bulbs].map(r => r.light);
        targets.forEach((light, i) => {
          pushColor(light.id, start, Math.min(end, start + beatStep), i % 2 === 0 ? colorA : colorB, 100, moment.kind);
        });
        break;
      }
      case 'white_flash_downbeat': {
        [...strips, ...bulbs].forEach(role => {
          pushColor(role.light.id, start, Math.min(end, start + beatStep * 0.5), WHITE, 100, moment.kind);
        });
        break;
      }
      case 'blackout_bar': {
        [...strips, ...bulbs].forEach(role => {
          pushColor(role.light.id, start, end, DARK, 0, moment.kind);
        });
        plugs.forEach(role => pushOnOff(role.light.id, start, end, false, moment.kind));
        break;
      }
      case 'build_2bars': {
        const steps = 4;
        const span = Math.max(beatStep, end - start);
        for (let step = 0; step < steps; step++) {
          const t0 = start + (span * step) / steps;
          const t1 = start + (span * (step + 1)) / steps;
          const brightness = 40 + step * 15;
          bulbs.forEach(role => pushColor(role.light.id, t0, t1, colorA, brightness, moment.kind));
          strips.forEach(role => pushColor(role.light.id, t0, t1, colorB, brightness, moment.kind));
        }
        break;
      }
      case 'ripple_lr': {
        const chain = strips.length > 0 ? strips : bulbs;
        chain.forEach((role, i) => {
          const t0 = start + i * beatStep * 0.5;
          const t1 = Math.min(end, t0 + beatStep);
          if (t0 >= end) return;
          pushColor(role.light.id, t0, t1, i % 2 === 0 ? colorA : colorB, 95, moment.kind);
        });
        break;
      }
      case 'plug_energy_hit': {
        plugs.forEach(role => pushOnOff(role.light.id, start, end, true, moment.kind));
        break;
      }
      default:
        break;
    }
  }

  report.cues = extra.length;
  // Moments overlay: append after base so later same-time cues win in exporters that last-write; keep base intact.
  return { effects: [...input.effects, ...extra], report };
}

/** True when a cue belongs to the Moment accent track. */
export function isMomentCue(effect: Pick<Effect, 'parameters'>): boolean {
  return typeof effect.parameters.moment === 'string' && effect.parameters.moment.length > 0;
}

/** Describe moments for Director / UI. */
export function formatMomentsSummary(moments: readonly ShowMoment[]): string {
  const accepted = moments.filter(m => m.accepted);
  if (accepted.length === 0) return 'No accent moments';
  const counts = new Map<MomentKind, number>();
  for (const m of accepted) counts.set(m.kind, (counts.get(m.kind) ?? 0) + 1);
  return [...counts.entries()]
    .map(([kind, n]) => `${MOMENT_LABELS[kind]}${n > 1 ? ` ×${n}` : ''}`)
    .join(', ');
}

/** Helper for tests / UI: peak → nearest section tier. */
export function peakSectionTier(plan: SongPlan, peak: EnergyPeak): EnergyTier {
  return sectionAt(plan.sections, peak.time)?.energyTier ?? 'groove';
}

// Re-export beatGrid usage for callers that pass timeline points
export function beatsForMoments(
  timeline: { time: number; beat?: boolean }[],
  bpm: number,
  duration: number
): number[] {
  return beatGrid(timeline as Parameters<typeof beatGrid>[0], bpm, duration);
}
