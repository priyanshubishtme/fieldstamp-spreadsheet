// Pixel fallback when OCR yields nothing. Detects text-like regions in the bottom 45%.
import type { BackgroundStyle, Box, Side, WatermarkCluster } from '../types';
import type { RawImage } from './ocrPreprocess';
import { luminance } from './ocrPreprocess';

export interface HeuristicOptions {
  /** Fraction of the frame from the bottom that may hold watermarks. Default 0.45. */
  band?: number;
  /** Luminance difference from local background to call a pixel "ink". Default 42. */
  inkThreshold?: number;
}

export interface HeuristicRegionResult {
  side: Side;
  box: Box;
  inkPixels: number;
  density: number;
  background: [number, number, number];
  backgroundVariance: number;
  textColor: [number, number, number];
  backgroundStyle: BackgroundStyle;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1))));
  return sorted[idx];
}

/** Analyze one half of the bottom band and estimate the card box and colours. */
export function analyzeHalf(
  img: RawImage,
  side: Side,
  opts: HeuristicOptions = {},
): HeuristicRegionResult | null {
  const band = opts.band ?? 0.45;
  const inkThreshold = opts.inkThreshold ?? 42;
  const W = img.width;
  const H = img.height;
  if (W === 0 || H === 0) return null;
  const y0 = Math.floor(H * (1 - band));
  const xStart = side === 'left' ? 0 : Math.floor(W / 2);
  const xEnd = side === 'left' ? Math.floor(W / 2) : W;

  // Histogram of luminance to find the dominant background level.
  const hist = new Uint32Array(256);
  allLum(hist, img, xStart, y0, xEnd, H);
  const lumP50 = histPercentile(hist, 0.5);
  const lumP05 = histPercentile(hist, 0.05);
  const lumP95 = histPercentile(hist, 0.95);

  // Ink = pixels far from the dominant background level (bright text on dark card or vice versa).
  const meanL = histMean(hist);
  const darkText = meanL > 150;
  const bgLevel = darkText ? lumP95 : lumP05;

  let minX = W;
  let maxX = -1;
  let minY = H;
  let maxY = -1;
  let ink = 0;

  // Row/column ink counts to reject single-pixel noise.
  const rowCounts = new Uint32Array(H - y0);
  const rowInk: number[][] = [];
  for (let y = y0; y < H; y++) {
    for (let x = xStart; x < xEnd; x++) {
      const o = (y * W + x) * 4;
      const l = luminance(img.data[o], img.data[o + 1], img.data[o + 2]);
      const diff = darkText ? bgLevel - l : l - bgLevel;
      if (diff >= inkThreshold) {
        ink++;
        rowCounts[y - y0]++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (rowInk.length < 0) rowInk.push([x, y]);
      }
    }
  }
  if (ink === 0) return null;

  // Noise filter: keep rows with enough ink and expand the box using them.
  const minRowInk = Math.max(2, Math.floor((xEnd - xStart) * 0.004));
  let top = -1;
  let bottom = -1;
  for (let r = 0; r < rowCounts.length; r++) {
    if (rowCounts[r] >= minRowInk) {
      if (top < 0) top = r;
      bottom = r;
    }
  }
  if (top < 0) return null;
  // Recompute bounds only within ink rows.
  const tol = Math.max(2, Math.round((H - y0) * 0.01));
  let bx1 = W;
  let bx2 = -1;
  for (let y = y0 + top; y <= y0 + bottom; y++) {
    for (let x = xStart; x < xEnd; x++) {
      const o = (y * W + x) * 4;
      const l = luminance(img.data[o], img.data[o + 1], img.data[o + 2]);
      const diff = darkText ? bgLevel - l : l - bgLevel;
      if (diff >= inkThreshold) {
        if (x < bx1) bx1 = x;
        if (x > bx2) bx2 = x;
      }
    }
  }
  if (bx2 < bx1) return null;
  // Pad the text bounds to a card approximation.
  const padX = Math.max(4, Math.round((bx2 - bx1 + 1) * 0.05));
  const padY = Math.max(4, Math.round((bottom - top + 1) * 0.12));
  const cxp1 = Math.max(xStart, bx1 - padX);
  const cxp2 = Math.min(xEnd, bx2 + padX);
  const cyp1 = Math.max(y0, y0 + top - padY);
  const cyp2 = Math.min(H - 1, y0 + bottom + padY);

  minX = cxp1;
  maxX = cxp2;
  minY = cyp1;
  maxY = cyp2;

  // Background and foreground colors from sampled pixels.
  const bgSamples: number[] = [];
  const bgRgb = [0, 0, 0];
  const fgSamples: { l: number; r: number; g: number; b: number }[] = [];
  const stepX = Math.max(1, Math.floor((xEnd - xStart) / 80));
  const stepY = Math.max(1, Math.floor((H - y0) / 60));
  for (let y = y0; y < H; y += stepY) {
    for (let x = xStart; x < xEnd; x += stepX) {
      const o = (y * W + x) * 4;
      const r = img.data[o];
      const g = img.data[o + 1];
      const b = img.data[o + 2];
      const l = luminance(r, g, b);
      bgSamples.push(l);
      bgRgb[0] += r;
      bgRgb[1] += g;
      bgRgb[2] += b;
      fgSamples.push({ l, r, g, b });
    }
  }
  const count = bgSamples.length;
  const bgMean: [number, number, number] = [
    Math.round(bgRgb[0] / count),
    Math.round(bgRgb[1] / count),
    Math.round(bgRgb[2] / count),
  ];
  const mean = bgSamples.reduce((a, b) => a + b, 0) / Math.max(1, count);
  const variance =
    bgSamples.reduce((a, b) => a + (b - mean) * (b - mean), 0) / Math.max(1, count);

  // Foreground = top 18% contrast pixels (by distance from background mean).
  fgSamples.sort((a, b) => Math.abs(b.l - mean) - Math.abs(a.l - mean));
  const topN = Math.max(4, Math.floor(fgSamples.length * 0.18));
  let fr = 0;
  let fgG = 0;
  let fb = 0;
  for (let i = 0; i < Math.min(topN, fgSamples.length); i++) {
    fr += fgSamples[i].r;
    fgG += fgSamples[i].g;
    fb += fgSamples[i].b;
  }
  const fgCount = Math.min(topN, fgSamples.length) || 1;
  const textColor: [number, number, number] = [
    Math.round(fr / fgCount),
    Math.round(fgG / fgCount),
    Math.round(fb / fgCount),
  ];

  const backgroundStyle: BackgroundStyle =
    variance < 140 ? 'solid' : variance < 1400 ? 'semi-transparent' : 'transparent';

  const total = Math.max(1, (xEnd - xStart) * (H - y0));
  return {
    side,
    box: {
      x: minX / W,
      y: minY / H,
      w: (maxX - minX + 1) / W,
      h: (maxY - minY + 1) / H,
    },
    inkPixels: ink,
    density: ink / total,
    background: bgMean,
    backgroundVariance: variance,
    textColor,
    backgroundStyle,
  };
}

function allLum(hist: Uint32Array, img: RawImage, xStart: number, y0: number, xEnd: number, yEnd: number): void {
  for (let y = y0; y < yEnd; y++) {
    for (let x = xStart; x < xEnd; x++) {
      const o = (y * img.width + x) * 4;
      const l = Math.round(luminance(img.data[o], img.data[o + 1], img.data[o + 2]));
      hist[Math.max(0, Math.min(255, l))]++;
    }
  }
}

function histPercentile(hist: Uint32Array, p: number): number {
  let total = 0;
  for (let i = 0; i < 256; i++) total += hist[i];
  const target = total * p;
  let acc = 0;
  for (let i = 0; i < 256; i++) {
    acc += hist[i];
    if (acc >= target) return i;
  }
  return 255;
}

function histMean(hist: Uint32Array): number {
  let total = 0;
  let sum = 0;
  for (let i = 0; i < 256; i++) {
    total += hist[i];
    sum += hist[i] * i;
  }
  return total ? sum / total : 0;
}

function rgbHex(rgb: [number, number, number]): string {
  return (
    '#' +
    rgb
      .map((c) => Math.max(0, Math.min(255, Math.round(c))).toString(16).padStart(2, '0'))
      .join('')
  );
}

/** Detect watermark cards in the bottom \u226445% of the frame. */
export function heuristicDetect(img: RawImage, opts: HeuristicOptions = {}): WatermarkCluster[] {
  const out: WatermarkCluster[] = [];
  for (const side of ['left', 'right'] as Side[]) {
    const r = analyzeHalf(img, side, opts);
    if (!r) continue;
    // Require a meaningful, text-like amount of ink so blank halves and grain produce nothing.
    if (r.density < 0.0012 || r.box.w < 0.06 || r.box.h < 0.014 || r.inkPixels < 80) continue;
    out.push({
      side,
      box: r.box,
      fields: {},
      rawText: '',
      engine: 'heuristic',
      exact: false,
      backgroundStyle: r.backgroundStyle,
      textColor: rgbHex(r.textColor),
      lines: [],
    });
  }
  return out;
}

/** Estimate the dominant colours inside an arbitrary box (used for edit styles). */
export function sampleBoxColors(
  img: RawImage,
  box: Box,
): { background: [number, number, number]; variance: number; textColor: [number, number, number] } {
  const W = img.width;
  const H = img.height;
  const x0 = Math.max(0, Math.floor(box.x * W));
  const y0 = Math.max(0, Math.floor(box.y * H));
  const x1 = Math.min(W, Math.ceil((box.x + box.w) * W));
  const y1 = Math.min(H, Math.ceil((box.y + box.h) * H));
  const lums: number[] = [];
  const px: { l: number; r: number; g: number; b: number }[] = [];
  const rSum = [0, 0, 0];
  const stepX = Math.max(1, Math.floor((x1 - x0) / 120));
  const stepY = Math.max(1, Math.floor((y1 - y0) / 100));
  for (let y = y0; y < y1; y += stepY) {
    for (let x = x0; x < x1; x += stepX) {
      const o = (y * W + x) * 4;
      const r = img.data[o];
      const g = img.data[o + 1];
      const b = img.data[o + 2];
      const l = luminance(r, g, b);
      lums.push(l);
      px.push({ l, r, g, b });
      rSum[0] += r;
      rSum[1] += g;
      rSum[2] += b;
    }
  }
  if (lums.length === 0) {
    return { background: [0, 0, 0], variance: 0, textColor: [255, 255, 255] };
  }
  const mean = lums.reduce((a, b) => a + b, 0) / lums.length;
  const variance = lums.reduce((a, b) => a + (b - mean) * (b - mean), 0) / lums.length;
  // Background = average of pixels near the dominant (median) luminance, not text pixels.
  const sortedLums = [...lums].sort((a, b) => a - b);
  const medianLum = sortedLums[Math.floor(sortedLums.length / 2)];
  const bgBand = Math.max(18, (sortedLums[sortedLums.length - 1] - sortedLums[0]) * 0.15);
  let bgN = 0;
  let bgR = 0;
  let bgG = 0;
  let bgB = 0;
  for (const p of px) {
    if (Math.abs(p.l - medianLum) <= bgBand) {
      bgN++;
      bgR += p.r;
      bgG += p.g;
      bgB += p.b;
    }
  }
  void rSum;
  const background: [number, number, number] = bgN
    ? [Math.round(bgR / bgN), Math.round(bgG / bgN), Math.round(bgB / bgN)]
    : [Math.round(rSum[0] / lums.length), Math.round(rSum[1] / lums.length), Math.round(rSum[2] / lums.length)];
  px.sort((a, b) => Math.abs(b.l - mean) - Math.abs(a.l - mean));
  const topN = Math.max(1, Math.floor(px.length * 0.18));
  let fr = 0;
  let fg = 0;
  let fb = 0;
  for (let i = 0; i < topN; i++) {
    fr += px[i].r;
    fg += px[i].g;
    fb += px[i].b;
  }
  const textColor: [number, number, number] = [
    Math.round(fr / topN),
    Math.round(fg / topN),
    Math.round(fb / topN),
  ];
  return { background, variance, textColor };
}

export { percentile, rgbHex };
