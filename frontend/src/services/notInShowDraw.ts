/**
 * How the 2D preview draws a light that is not in the show: a dim, unlit outline, whatever the timeline holds (the show
 * never touches it). The "not in show" label is a normal label block (see `labelLayout.ts`) so it cannot overlap the label
 * of a light close by. Kept out of `EffectMapper.vue` so that component only calls it.
 */
import type { Light } from '../types/models';
import { notInShowLabel } from './lightsInShow';
import { notInShowLabelLines, type LabelBlock } from './labelLayout';

export const NOT_IN_SHOW_LABEL = notInShowLabel();

type OutlineLight = Pick<Light, 'name' | 'position' | 'hasSegments' | 'segmentCount'> & { type?: string };

/** The dashed, dimmed outline only (no text). */
export function drawNotInShowLight(ctx: CanvasRenderingContext2D, light: OutlineLight): void {
  const { x, y } = light.position;
  const isStrip = !!light.hasSegments && !!light.segmentCount;
  ctx.save();
  ctx.globalAlpha = 0.35;
  ctx.strokeStyle = '#ffffff';
  ctx.setLineDash([5, 4]);
  ctx.lineWidth = 2;
  ctx.fillStyle = 'rgba(0, 0, 0, 0.3)';
  if (isStrip) {
    ctx.fillRect(x - 60, y - 10, 120, 20);
    ctx.strokeRect(x - 60, y - 10, 120, 20);
  } else {
    ctx.beginPath();
    ctx.arc(x, y, 15, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }
  ctx.restore();
}

/** The label of a not-in-show light: its name and the "NOT IN SHOW" tag, positioned like the labels of the other lights. */
export function notInShowLabelBlock(light: OutlineLight & { id: string }): LabelBlock {
  const isStrip = !!light.hasSegments && !!light.segmentCount;
  return {
    id: light.id,
    x: light.position.x,
    y: light.position.y + (isStrip ? 30 : 45),
    lines: notInShowLabelLines(light, NOT_IN_SHOW_LABEL)
  };
}
