/**
 * Collision-free labels for the 2D light canvases (Step 2 placement canvas and the Preview step). Lights placed close
 * together drew their names on top of each other; this lays the labels out before anything is drawn:
 *
 * 1. a label stays where it was (centred under its light) when it overlaps no label already placed;
 * 2. otherwise its name is abbreviated ("Garage ro…") and tried in place again;
 * 3. otherwise it is stacked: moved down below the labels it overlaps (at most `maxStackRows` times);
 * 4. otherwise abbreviated and stacked; as a last resort (a pile of lights on one spot) it keeps stacking down the
 *    canvas until it is clear of every other label.
 *
 * Pure (no Vue, no DOM): the canvas passes a `measure` function (`ctx.measureText`), the checks pass a fixed-width one.
 * Labels are processed top to bottom, then left to right, so the result never depends on the lights' list order.
 */
import type { Light } from '../types/models';

/** One line of a label: text, canvas font, colour. Only the first line (the name) is ever abbreviated. */
export interface LabelLine {
  text: string;
  font: string;
  color: string;
  /** Alpha for this line, 1 when absent. */
  alpha?: number;
}

/** A label before layout. `x` is its centre, `y` the baseline of its first line. */
export interface LabelBlock {
  id: string;
  x: number;
  y: number;
  lines: LabelLine[];
}

/** A label after layout: the same block with its final `y`, and what was done to it. */
export interface PlacedLabel extends LabelBlock {
  /** How far the label was moved down from its light (0 when it stayed). */
  dy: number;
  abbreviated: boolean;
  /** The rectangle the label occupies (canvas pixels). */
  box: { left: number; top: number; right: number; bottom: number };
}

export type MeasureText = (text: string, font: string) => number;

export interface LabelLayoutOptions {
  lineHeight?: number;
  /** Rows a label may be pushed down before it is abbreviated as well. */
  maxStackRows?: number;
  /** Width an abbreviated name is cut to, in canvas pixels. */
  abbreviatedWidth?: number;
}

const DEFAULTS = { lineHeight: 13, maxStackRows: 3, abbreviatedWidth: 64 };
/** Rows the last-resort stacking may use (a pile of lights on one spot): far from its light, but never on another label. */
const MAX_FALLBACK_ROWS = 60;
/** Distance from a baseline up to the top of its text. */
const ASCENT = 10;

/** `name` cut to fit `maxWidth` with an ellipsis; the name unchanged when it already fits. */
export function abbreviateLabel(name: string, font: string, maxWidth: number, measure: MeasureText): string {
  if (measure(name, font) <= maxWidth) return name;
  let end = name.length;
  while (end > 1 && measure(`${name.slice(0, end).trimEnd()}…`, font) > maxWidth) end--;
  return `${name.slice(0, end).trimEnd()}…`;
}

const blockWidth = (lines: readonly LabelLine[], measure: MeasureText): number =>
  lines.reduce((widest, line) => Math.max(widest, measure(line.text, line.font)), 0);

const boxFor = (x: number, y: number, width: number, lineCount: number, lineHeight: number) => ({
  left: x - width / 2,
  right: x + width / 2,
  top: y - ASCENT,
  bottom: y - ASCENT + lineCount * lineHeight
});

type Box = PlacedLabel['box'];

const overlaps = (a: Box, b: Box): boolean => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

/** Lay the labels out; returns them in the order of `blocks`. */
export function layoutLabelBlocks(blocks: readonly LabelBlock[], measure: MeasureText, options: LabelLayoutOptions = {}): PlacedLabel[] {
  const { lineHeight, maxStackRows, abbreviatedWidth } = { ...DEFAULTS, ...options };
  const placed: PlacedLabel[] = [];
  const order = blocks
    .map((block, index) => ({ block, index }))
    .sort((a, b) => a.block.y - b.block.y || a.block.x - b.block.x || (a.block.id < b.block.id ? -1 : a.block.id > b.block.id ? 1 : 0));
  const result = new Map<number, PlacedLabel>();

  for (const { block, index } of order) {
    const full = block.lines;
    const short = block.lines.map((line, i) =>
      i === 0 ? { ...line, text: abbreviateLabel(line.text, line.font, abbreviatedWidth, measure) } : line
    );
    const isShortened = short[0] !== undefined && short[0].text !== full[0]?.text;

    /** Try one version of the label: at its light, then stacked below what it hits. Returns the box when it fits. */
    const attempt = (lines: LabelLine[], maxRows: number): { dy: number; box: Box } | null => {
      const width = blockWidth(lines, measure);
      let dy = 0;
      for (let row = 0; row <= maxRows; row++) {
        const box = boxFor(block.x, block.y + dy, width, lines.length, lineHeight);
        const hit = placed.filter(other => overlaps(box, other.box));
        if (hit.length === 0) return { dy, box };
        dy += Math.max(...hit.map(other => other.box.bottom)) + 1 - box.top;
      }
      return null;
    };

    let chosen: { lines: LabelLine[]; dy: number; box: Box; abbreviated: boolean } | null = null;
    const tries: Array<[LabelLine[], number, boolean]> = [[full, 0, false]];
    if (isShortened) tries.push([short, 0, true]);
    tries.push([full, maxStackRows, false]);
    if (isShortened) tries.push([short, maxStackRows, true]);
    for (const [lines, rows, abbreviated] of tries) {
      const fit = attempt(lines, rows);
      if (fit) {
        chosen = { lines, abbreviated, ...fit };
        break;
      }
    }
    if (!chosen) {
      // Crowded beyond saving: draw the short label at the bottom of the stack rather than over another label.
      const lines = isShortened ? short : full;
      const width = blockWidth(lines, measure);
      let dy = 0;
      for (let row = 0; row <= MAX_FALLBACK_ROWS; row++) {
        const box = boxFor(block.x, block.y + dy, width, lines.length, lineHeight);
        const hit = placed.filter(other => overlaps(box, other.box));
        if (hit.length === 0) break;
        dy += Math.max(...hit.map(other => other.box.bottom)) + 1 - box.top;
      }
      chosen = { lines, abbreviated: isShortened, dy, box: boxFor(block.x, block.y + dy, width, lines.length, lineHeight) };
    }

    const label: PlacedLabel = { ...block, lines: chosen.lines, y: block.y + chosen.dy, dy: chosen.dy, abbreviated: chosen.abbreviated, box: chosen.box };
    placed.push(label);
    result.set(index, label);
  }
  return blocks.map((_, index) => result.get(index)!);
}

/** True when two placed labels overlap (used by the checks, and a safety net for callers). */
export function labelsOverlap(labels: readonly PlacedLabel[]): boolean {
  for (let i = 0; i < labels.length; i++) {
    for (let j = i + 1; j < labels.length; j++) if (overlaps(labels[i].box, labels[j].box)) return true;
  }
  return false;
}

/** Draw placed labels (one `fillText` per line, centred on `x`). Leaves the context state as it found it. */
export function drawLabelBlocks(ctx: CanvasRenderingContext2D, labels: readonly PlacedLabel[], lineHeight = DEFAULTS.lineHeight): void {
  ctx.save();
  ctx.textAlign = 'center';
  for (const label of labels) {
    label.lines.forEach((line, i) => {
      ctx.globalAlpha = line.alpha ?? 1;
      ctx.font = line.font;
      ctx.fillStyle = line.color;
      ctx.fillText(line.text, label.x, label.y + i * lineHeight);
    });
  }
  ctx.restore();
}

/** The "not in show" label lines of a light the show never touches (name, then a small amber tag). */
export function notInShowLabelLines(light: Pick<Light, 'name'>, tag: string, nameFont = '11px sans-serif'): LabelLine[] {
  return [
    { text: light.name, font: nameFont, color: '#ffffff', alpha: 0.6 },
    { text: tag.toUpperCase(), font: 'bold 10px sans-serif', color: '#f59e0b' }
  ];
}
