// Per-frame, per-cell light features from raw RGB frames (frames are never stored).
import { streamFrames } from './media.mjs';

export const HUE_NAMES = ['red', 'amber', 'lime', 'green', 'cyan', 'blue', 'violet', 'magenta'];
export const WHITE = 8; // dominant bucket id for white; DARK (9) means the cell is not lit
export const DARK = 9;
export const BUCKET_NAMES = [...HUE_NAMES, 'white', 'dark'];

/**
 * A pixel is "lit" when max(R,G,B)/255 >= litV. Lit pixels with saturation < whiteSat count as white,
 * otherwise they go into one of 8 hue buckets of 45 degrees centred on red, amber, lime, ...
 * A cell is dark (bucket DARK) when its lit fraction is below cellDarkFrac.
 */
export const DEFAULT_VIDEO_PARAMS = { fps: 20, width: 320, cols: 6, rows: 4, litV: 0.35, whiteSat: 0.25, cellDarkFrac: 0.02 };

export async function extractVideoFeatures(file, info, params = DEFAULT_VIDEO_PARAMS) {
  const { fps, width: W, cols, rows, litV, whiteSat, cellDarkFrac } = params;
  const H = Math.round((info.height * W) / info.width / 2) * 2;
  const cells = cols * rows, maxFrames = Math.ceil(info.durationS * fps) + 40;
  const colOf = Uint8Array.from({ length: W }, (_, x) => Math.floor((x * cols) / W));
  const rowOf = Uint8Array.from({ length: H }, (_, y) => Math.floor((y * rows) / H));
  const cellPixels = new Float64Array(cells);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) cellPixels[rowOf[y] * cols + colOf[x]]++;
  const litMin = Math.round(litV * 255);

  const luma = new Float32Array(maxFrames * cells), lit = new Float32Array(maxFrames * cells);
  const hue = new Uint8Array(maxFrames * cells);
  const gLuma = new Float32Array(maxFrames), gLit = new Float32Array(maxFrames);
  const gHist = new Float32Array(maxFrames * 10); // fraction of the frame per bucket (8 hues, white, dark)
  const lumaSum = new Float64Array(cells), litCnt = new Int32Array(cells), hist = new Int32Array(cells * 9);

  const n = await streamFrames(file, { fps, width: W, height: H }, (buf, f) => {
    if (f >= maxFrames) return;
    lumaSum.fill(0); litCnt.fill(0); hist.fill(0);
    for (let y = 0, p = 0; y < H; y++) {
      const rowBase = rowOf[y] * cols;
      for (let x = 0; x < W; x++, p += 3) {
        const r = buf[p], g = buf[p + 1], b = buf[p + 2], c = rowBase + colOf[x];
        lumaSum[c] += (r * 77 + g * 150 + b * 29) >> 8;
        const mx = r > g ? (r > b ? r : b) : g > b ? g : b;
        if (mx < litMin) continue;
        litCnt[c]++;
        const mn = r < g ? (r < b ? r : b) : g < b ? g : b, d = mx - mn;
        if (d < whiteSat * mx) { hist[c * 9 + 8]++; continue; }
        let h = mx === r ? (g - b) / d : mx === g ? 2 + (b - r) / d : 4 + (r - g) / d;
        h = ((h * 60) % 360 + 360) % 360;
        hist[c * 9 + Math.floor(((h + 22.5) % 360) / 45)]++;
      }
    }
    let totalLuma = 0, totalLit = 0;
    for (let c = 0; c < cells; c++) {
      const idx = f * cells + c;
      luma[idx] = lumaSum[c] / cellPixels[c] / 255;
      lit[idx] = litCnt[c] / cellPixels[c];
      totalLuma += lumaSum[c]; totalLit += litCnt[c];
      let best = 0;
      for (let k = 1; k < 9; k++) if (hist[c * 9 + k] > hist[c * 9 + best]) best = k;
      hue[idx] = lit[idx] < cellDarkFrac ? DARK : best;
      for (let k = 0; k < 9; k++) gHist[f * 10 + k] += hist[c * 9 + k] / (W * H);
    }
    gLuma[f] = totalLuma / (W * H) / 255;
    gLit[f] = totalLit / (W * H);
    gHist[f * 10 + 9] = 1 - gLit[f];
  });
  const cut = (a, k) => a.slice(0, n * k);
  return {
    fps, frames: n, cols, rows, cells, width: W, height: H,
    luma: cut(luma, cells), lit: cut(lit, cells), hue: cut(hue, cells),
    gLuma: cut(gLuma, 1), gLit: cut(gLit, 1), gHist: cut(gHist, 10),
  };
}
