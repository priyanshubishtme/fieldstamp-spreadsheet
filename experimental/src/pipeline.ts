// Browser pipeline: OCR -> match -> reconcile -> canvas render -> EXIF -> ZIP export.
import JSZip from 'jszip';
import type {
  BackgroundStyle,
  Box,
  DiffState,
  DoubleRule,
  EditBox,
  EditMethod,
  Field,
  FieldActions,
  FieldMap,
  Flag,
  LogLine,
  OcrWord,
  PhotoRecord,
  Side,
  StyleChoice,
  StyleOptions,
  WatermarkCluster,
} from './types';
import { FIELDS, defaultStyle } from './types';
import { matchPhoto, proposeOutputPath } from './utils/match';
import type { ExcelRecord } from './utils/xlsxParse';
import {
  reconcile,
  diffState,
  buildFinalFields,
  hasNoUpdates,
  updatedFields,
  untouchedFields,
  norm,
} from './utils/reconcile';
import { locateValue, wordsToLines } from './utils/tokenLocate';
import { expandToCard, normalizeBox, padBox, clampBox, clamp01, unionBoxes } from './utils/boxExpand';
import { dedupeExtras, extrasFromRaw, splitRawText } from './utils/dedupeExtras';
import { heuristicDetect, sampleBoxColors } from './utils/heuristicOcr';
import {
  mutateExif,
  readExifSummary,
  parseDateParts,
  parseTimeParts,
  formatDisplayDate,
  formatDisplayTime,
  isUnparseableField,
} from './utils/exifMutate';
import { cloneZipWithEdits } from './utils/zipClone';
import { buildFlagsReport } from './utils/flagsReport';
import type { ExifSummary } from './utils/exifMutate';
import type { RawImage } from './utils/ocrPreprocess';

// ---------------------------------------------------------------------------
// Phone storage detection
// ---------------------------------------------------------------------------

export function detectPhoneStorage(
  filename: string,
  path: string,
  exif: ExifSummary,
  keepOriginal: boolean,
): { flagged: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const hay = `${filename} ${path}`;
  if (/(phone|storage|whatsapp|gallery)/i.test(hay)) {
    const m = hay.match(/(phone|storage|whatsapp|gallery)/i);
    reasons.push(`Name/path contains "${m?.[1] ?? 'phone'}"`);
  }
  const sw = exif.software ?? '';
  if (/(whatsapp|instagram|camera360|phone|storage|gallery|android|ios|messenger|telegram)/i.test(sw)) {
    reasons.push(`EXIF Software: ${sw}`);
  }
  const cam = `${exif.make ?? ''} ${exif.model ?? ''}`;
  if (/(iphone|samsung|sm-|pixel|redmi|xiaomi|oppo|vivo|huawei|infinix|tecno|realme|oneplus|motorola)/i.test(cam)) {
    reasons.push(`EXIF camera: ${cam.trim()}`);
  }
  if (keepOriginal) reasons.push('Excel keep_original is set');
  return { flagged: reasons.length > 0, reasons };
}

// ---------------------------------------------------------------------------
// OCR worker client (one worker for the whole session)
// ---------------------------------------------------------------------------

interface WorkerOcrResponse {
  id: number;
  clusters: WatermarkCluster[];
  engine: 'local' | 'heuristic';
  exactCount: number;
  error?: string;
}

interface OcrJob {
  id: number;
  pixels: Uint8ClampedArray;
  width: number;
  height: number;
  resolve: (v: WorkerOcrResponse) => void;
  reject: (e: Error) => void;
  timer: number;
}

interface OcrSlot {
  worker: Worker;
  busy: boolean;
  job: OcrJob | null;
}

// Turbo pool: keep (almost) every core busy so large batches reach about 1 photo per second.
const OCR_POOL_SIZE = Math.max(
  3,
  Math.min(8, ((typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4) - 2),
);
const ocrSlots: OcrSlot[] = [];
const ocrQueue: OcrJob[] = [];
let ocrSeq = 1;

function createOcrSlot(): OcrSlot {
  const worker = new Worker(new URL('./worker/ocr.worker.ts', import.meta.url), { type: 'module' });
  const slot: OcrSlot = { worker, busy: false, job: null };
  worker.onmessage = (ev: MessageEvent<WorkerOcrResponse>) => {
    const res = ev.data;
    const job = slot.job;
    if (job && job.id === res.id) {
      window.clearTimeout(job.timer);
      slot.busy = false;
      slot.job = null;
      job.resolve(res);
      drainOcrQueue();
    }
  };
  worker.onerror = (ev) => {
    const err = new Error(ev.message || 'OCR worker error');
    const job = slot.job;
    if (job) {
      window.clearTimeout(job.timer);
      job.reject(err);
    }
    slot.busy = false;
    slot.job = null;
    const i = ocrSlots.indexOf(slot);
    if (i >= 0) ocrSlots.splice(i, 1);
    try {
      worker.terminate();
    } catch {
      // ignore
    }
    drainOcrQueue();
  };
  ocrSlots.push(slot);
  return slot;
}

function dispatchOcr(slot: OcrSlot, job: OcrJob): void {
  slot.busy = true;
  slot.job = job;
  const copy = new Uint8ClampedArray(job.pixels.length);
  copy.set(job.pixels);
  try {
    slot.worker.postMessage({ id: job.id, width: job.width, height: job.height, pixels: copy.buffer }, [copy.buffer]);
  } catch (err) {
    slot.busy = false;
    slot.job = null;
    job.reject(err instanceof Error ? err : new Error(String(err)));
    drainOcrQueue();
  }
}

function drainOcrQueue(): void {
  while (ocrQueue.length > 0) {
    let slot = ocrSlots.find((s) => !s.busy);
    if (!slot) {
      if (ocrSlots.length >= OCR_POOL_SIZE) return;
      slot = createOcrSlot();
    }
    const job = ocrQueue.shift() as OcrJob;
    dispatchOcr(slot, job);
  }
}

function runWorkerOcr(pixels: Uint8ClampedArray, width: number, height: number): Promise<WorkerOcrResponse> {
  return new Promise((resolve, reject) => {
    const job: OcrJob = { id: ocrSeq++, pixels, width, height, resolve, reject, timer: 0 };
    job.timer = window.setTimeout(() => {
      const qi = ocrQueue.indexOf(job);
      if (qi >= 0) {
        ocrQueue.splice(qi, 1);
        reject(new Error('OCR worker timeout'));
        return;
      }
      const slot = ocrSlots.find((s) => s.job === job);
      if (slot) {
        try {
          slot.worker.terminate();
        } catch {
          // ignore
        }
        const i = ocrSlots.indexOf(slot);
        if (i >= 0) ocrSlots.splice(i, 1);
        slot.busy = false;
        slot.job = null;
        reject(new Error('OCR worker timeout'));
        drainOcrQueue();
      }
    }, 90000);
    ocrQueue.push(job);
    drainOcrQueue();
  });
}

/** Start loading tesseract in every OCR worker early, while the ZIP is shown as pending. */
export function prewarmOcr(): void {
  for (let i = 0; i < OCR_POOL_SIZE; i++) {
    const slot = i < ocrSlots.length ? ocrSlots[i] : createOcrSlot();
    if (slot.busy) continue;
    try {
      slot.worker.postMessage({ id: ocrSeq++, width: 0, height: 0, pixels: new ArrayBuffer(0), warm: true });
    } catch {
      // ignore warm-up errors; the real OCR job reports them
    }
  }
}

// ---------------------------------------------------------------------------
// Image helpers
// ---------------------------------------------------------------------------

function canvasToBlob(canvas: HTMLCanvasElement, quality = 0.95): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('Canvas encode failed'))),
      'image/jpeg',
      quality,
    );
  });
}

function canvasFromBitmap(bitmap: ImageBitmap | HTMLImageElement, width: number, height: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = width;
  c.height = height;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('2D canvas not available');
  ctx.drawImage(bitmap, 0, 0, width, height);
  return c;
}

function rawFromCanvas(canvas: HTMLCanvasElement): RawImage {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('2D canvas not available');
  const id = ctx.getImageData(0, 0, canvas.width, canvas.height);
  return { width: id.width, height: id.height, data: id.data };
}

function boxToRect(box: Box, W: number, H: number): { x: number; y: number; w: number; h: number } {
  const x = Math.max(0, Math.round(box.x * W));
  const y = Math.max(0, Math.round(box.y * H));
  const x2 = Math.min(W, Math.max(x + 1, Math.round((box.x + box.w) * W)));
  const y2 = Math.min(H, Math.max(y + 1, Math.round((box.y + box.h) * H)));
  return { x, y, w: x2 - x, h: y2 - y };
}

function seededRandom(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function clamp255(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

interface Rgb {
  r: number;
  g: number;
  b: number;
}

function pxAt(data: Uint8ClampedArray, W: number, H: number, x: number, y: number): Rgb {
  const xi = Math.max(0, Math.min(W - 1, x));
  const yi = Math.max(0, Math.min(H - 1, y));
  const o = (yi * W + xi) * 4;
  return { r: data[o], g: data[o + 1], b: data[o + 2] };
}

/**
 * Fill a pixel rect from its boundary.
 * mode 'coons': bilinear boundary interpolation (Coons patch) with subtle grain and 4px feather.
 * mode 'column': tight vertical column interpolation (textured backgrounds).
 * mode 'gradient': median top/bottom colour linear gradient (uniform cards).
 */
function inpaintRect(
  ctx: CanvasRenderingContext2D,
  rect: { x: number; y: number; w: number; h: number },
  mode: 'coons' | 'column' | 'gradient',
  seed = 1,
  featherPx = 4,
): void {
  const W = ctx.canvas.width;
  const H = ctx.canvas.height;
  const x0 = Math.max(0, Math.round(rect.x));
  const y0 = Math.max(0, Math.round(rect.y));
  const x1 = Math.min(W, Math.round(rect.x + rect.w));
  const y1 = Math.min(H, Math.round(rect.y + rect.h));
  const w = x1 - x0;
  const h = y1 - y0;
  if (w <= 0 || h <= 0) return;
  // Read a padded region so boundary pixels are available.
  const pad = 3;
  const rx0 = Math.max(0, x0 - pad);
  const ry0 = Math.max(0, y0 - pad);
  const rx1 = Math.min(W, x1 + pad);
  const ry1 = Math.min(H, y1 + pad);
  const rw = rx1 - rx0;
  const rh = ry1 - ry0;
  const imgData = ctx.getImageData(rx0, ry0, rw, rh);
  const d = imgData.data;
  const sample = (ax: number, ay: number): Rgb => {
    // coordinates in absolute canvas space, clamped to the read region
    let sx = Math.max(rx0, Math.min(rx1 - 1, ax)) - rx0;
    let sy = Math.max(ry0, Math.min(ry1 - 1, ay)) - ry0;
    return pxAt(d, rw, rh, sx, sy);
  };
  const orig = new Uint8ClampedArray(d);
  const rand = seededRandom(seed * 2654435761 + x0 * 31 + y0 * 17);

  // Boundary samples for the whole rect.
  const topL = sample(x0 - 1, y0 - 1);
  const topR = sample(x1, y0 - 1);
  const botL = sample(x0 - 1, y1);
  const botR = sample(x1, y1);
  const edgeAt = (x: number, y: number, fallback: Rgb, which: 'top' | 'bottom' | 'left' | 'right'): Rgb => {
    if (which === 'top') {
      if (y0 <= 0) return fallback;
      return sample(x, y0 - 1);
    }
    if (which === 'bottom') {
      if (y1 >= H) return fallback;
      return sample(x, y1);
    }
    if (which === 'left') {
      if (x0 <= 0) return fallback;
      return sample(x0 - 1, y);
    }
    if (y1 >= H) return fallback;
    return sample(x1, y);
  };

  // Gradient endpoints: median colours just above and below the rect.
  let topMed: Rgb = topL;
  let botMed: Rgb = botL;
  if (mode === 'gradient') {
    const sampleRow = (y: number): Rgb => {
      const rs: number[] = [];
      const gs: number[] = [];
      const bs: number[] = [];
      for (let x = x0; x < x1; x++) {
        const p = sample(x, y);
        rs.push(p.r);
        gs.push(p.g);
        bs.push(p.b);
      }
      const med = (a: number[]) => {
        a.sort((p, q) => p - q);
        return a[Math.floor(a.length / 2)] ?? 0;
      };
      return { r: med(rs), g: med(gs), b: med(bs) };
    };
    topMed = y0 > 0 ? sampleRow(y0 - 1) : botL;
    botMed = y1 < H ? sampleRow(y1) : topL;
  }

  for (let j = 0; j < h; j++) {
    const y = y0 + j;
    const v = h > 1 ? j / (h - 1) : 0;
    for (let i = 0; i < w; i++) {
      const x = x0 + i;
      const u = w > 1 ? i / (w - 1) : 0;
      let fill: Rgb;
      if (mode === 'gradient') {
        fill = {
          r: lerp(topMed.r, botMed.r, v),
          g: lerp(topMed.g, botMed.g, v),
          b: lerp(topMed.b, botMed.b, v),
        };
      } else if (mode === 'column') {
        const a = edgeAt(x, y, botMed, 'top');
        const b = edgeAt(x, y, topMed, 'bottom');
        fill = { r: lerp(a.r, b.r, v), g: lerp(a.g, b.g, v), b: lerp(a.b, b.b, v) };
      } else {
        // Coons patch from the four edges.
        const top = edgeAt(x, y, topL, 'top');
        const bottom = edgeAt(x, y, botL, 'bottom');
        const left = edgeAt(x, y, topL, 'left');
        const right = edgeAt(x, y, topR, 'right');
        const c00 = topL;
        const c10 = topR;
        const c01 = botL;
        const c11 = botR;
        const coons = (ch: 'r' | 'g' | 'b') => {
          const t = (1 - u) * top[ch] + u * bottom[ch];
          const l = (1 - v) * left[ch] + v * right[ch];
          const corner =
            (1 - u) * (1 - v) * c00[ch] + u * (1 - v) * c10[ch] + (1 - u) * v * c01[ch] + u * v * c11[ch];
          return clamp255(t + l - corner);
        };
        fill = { r: coons('r'), g: coons('g'), b: coons('b') };
      }
      const grain = (rand() - 0.5) * 5;
      let fr = fill.r + grain;
      let fg = fill.g + grain;
      let fb = fill.b + grain;

      // Feather: blend the fill with the original pixels near the rect edge.
      if (featherPx > 0) {
        const dist = Math.min(i, j, w - 1 - i, h - 1 - j);
        if (dist < featherPx) {
          const weight = (dist + 1) / (featherPx + 1);
          const o = ((y - ry0) * rw + (x - rx0)) * 4;
          fr = lerp(orig[o], fr, weight);
          fg = lerp(orig[o + 1], fg, weight);
          fb = lerp(orig[o + 2], fb, weight);
        }
      }
      const o = ((y - ry0) * rw + (x - rx0)) * 4;
      d[o] = clamp255(fr);
      d[o + 1] = clamp255(fg);
      d[o + 2] = clamp255(fb);
      d[o + 3] = 255;
    }
  }
  ctx.putImageData(imgData, rx0, ry0);
}

function rgbCss(c: Rgb, alpha = 1): string {
  return `rgba(${c.r},${c.g},${c.b},${alpha})`;
}

function sampleForeground(
  data: Uint8ClampedArray,
  W: number,
  H: number,
  rect: { x: number; y: number; w: number; h: number },
): Rgb {
  const win = Math.max(1, Math.round(rect.h * 0.2));
  const x0 = Math.max(0, rect.x - win);
  const y0 = Math.max(0, rect.y - win);
  const x1 = Math.min(W, rect.x + rect.w + win);
  const y1 = Math.min(H, rect.y + rect.h + win);
  const lums: { l: number; r: number; g: number; b: number }[] = [];
  for (let y = y0; y < y1; y += 2) {
    for (let x = x0; x < x1; x += 2) {
      const p = pxAt(data, W, H, x, y);
      lums.push({ l: 0.299 * p.r + 0.587 * p.g + 0.114 * p.b, ...p });
    }
  }
  if (lums.length === 0) return { r: 255, g: 255, b: 255 };
  // Background = median luminance; foreground = top 18% contrast pixels.
  const sorted = [...lums].sort((a, b) => a.l - b.l);
  const median = sorted[Math.floor(sorted.length / 2)].l;
  const fg = [...lums].sort((a, b) => Math.abs(b.l - median) - Math.abs(a.l - median));
  const n = Math.max(1, Math.floor(fg.length * 0.18));
  let r = 0;
  let g = 0;
  let b = 0;
  for (let i = 0; i < n; i++) {
    r += fg[i].r;
    g += fg[i].g;
    b += fg[i].b;
  }
  return { r: Math.round(r / n), g: Math.round(g / n), b: Math.round(b / n) };
}

function parseHexColor(hex: string | undefined): Rgb | null {
  if (!hex) return null;
  const m = hex.trim().match(/^#?([0-9a-f]{6})$/i);
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function backgroundVarianceInBox(
  data: Uint8ClampedArray,
  W: number,
  H: number,
  rect: { x: number; y: number; w: number; h: number },
): { variance: number; bg: Rgb } {
  const lums: { l: number; r: number; g: number; b: number }[] = [];
  const stepX = Math.max(1, Math.floor(rect.w / 80));
  const stepY = Math.max(1, Math.floor(rect.h / 60));
  for (let y = rect.y; y < rect.y + rect.h; y += stepY) {
    for (let x = rect.x; x < rect.x + rect.w; x += stepX) {
      const p = pxAt(data, W, H, x, y);
      lums.push({ l: 0.299 * p.r + 0.587 * p.g + 0.114 * p.b, ...p });
    }
  }
  if (!lums.length) return { variance: 0, bg: { r: 0, g: 0, b: 0 } };
  const sorted = [...lums].sort((a, b) => a.l - b.l);
  const median = sorted[Math.floor(sorted.length / 2)].l;
  // Background variance uses the darker/dominant half near the median to ignore text.
  const near = sorted.filter((p) => Math.abs(p.l - median) <= 26);
  const pool = near.length ? near : sorted;
  const mean = pool.reduce((a, p) => a + p.l, 0) / pool.length;
  const variance = pool.reduce((a, p) => a + (p.l - mean) * (p.l - mean), 0) / pool.length;
  let r = 0;
  let g = 0;
  let b = 0;
  for (const p of pool) {
    r += p.r;
    g += p.g;
    b += p.b;
  }
  return {
    variance,
    bg: { r: Math.round(r / pool.length), g: Math.round(g / pool.length), b: Math.round(b / pool.length) },
  };
}

const FONT_STACK = '"DejaVu Sans", "Segoe UI", Arial, Helvetica, sans-serif';

interface DrawTextOptions {
  rect: { x: number; y: number; w: number; h: number };
  text: string;
  fontSize: number;
  color: string;
  weight?: number;
  clip?: { x: number; y: number; w: number; h: number };
  shadow?: boolean;
  align?: 'left' | 'center';
  autoShrink?: boolean;
  baseline?: 'top' | 'middle' | 'alphabetic';
  letterSpacing?: number;
}

function drawText(ctx: CanvasRenderingContext2D, o: DrawTextOptions): number {
  const clip = o.clip ?? o.rect;
  ctx.save();
  ctx.beginPath();
  ctx.rect(clip.x, clip.y, clip.w, clip.h);
  ctx.clip();
  let fs = Math.max(6, o.fontSize);
  const weight = o.weight ?? 600;
  const setFont = () => {
    ctx.font = `${weight} ${fs}px ${FONT_STACK}`;
  };
  setFont();
  let width = ctx.measureText(o.text).width;
  if (width > o.rect.w - 2) {
    const factor = (o.rect.w - 2) / width;
    if (o.autoShrink !== false) {
      fs = Math.max(6, fs * factor);
      setFont();
      width = ctx.measureText(o.text).width;
    }
  }
  const x = o.align === 'center' ? o.rect.x + (o.rect.w - width) / 2 : o.rect.x + (o.baseline === 'alphabetic' ? 0 : 1);
  const y =
    o.baseline === 'top'
      ? o.rect.y + fs * 0.82
      : o.baseline === 'alphabetic'
        ? o.rect.y
        : o.rect.y + (o.rect.h + fs * 0.72) / 2;
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  if (o.shadow !== false) {
    ctx.shadowColor = 'rgba(0,0,0,0.5)';
    ctx.shadowBlur = Math.max(1, fs * 0.08);
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = Math.max(1, fs * 0.05);
  } else {
    ctx.shadowColor = 'transparent';
  }
  ctx.fillStyle = o.color;
  ctx.fillText(o.text, x, y);
  // Crisp second pass without shadow.
  ctx.shadowColor = 'transparent';
  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;
  ctx.fillText(o.text, x, y);
  ctx.restore();
  return fs;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

export interface RenderPlan {
  before: FieldMap;
  final: FieldMap;
  actions: FieldActions;
  editMethod: EditMethod;
  style: StyleOptions;
  clusters: WatermarkCluster[];
  primarySide: Side;
  removalBoxes: Box[];
  extraStampBoxes: EditBox[];
  /** Linked primary stamp box if moved/resized by the operator (forces full redraw there). */
  movedStampBox: Box | null;
  removedCluster?: WatermarkCluster;
  stampLabel?: string;
  keepOriginal: boolean;
}

export function buildLinesForCard(fields: FieldMap, extras: string[], label?: string): string[] {
  const lines: string[] = [];
  if (label && label.trim()) lines.push(label.trim());
  const date = fields.date?.trim();
  const time = fields.time?.trim();
  if (date) lines.push(`Date: ${date}`);
  if (time) lines.push(`Time: ${time}`);
  const lat = fields.latitude?.trim();
  const lng = fields.longitude?.trim();
  if (lat && lng) lines.push(`Lat: ${lat}   Long: ${lng}`);
  else if (lat) lines.push(`Lat: ${lat}`);
  else if (lng) lines.push(`Long: ${lng}`);
  const acc = fields.accuracy?.trim();
  const elev = fields.elevation?.trim();
  if (acc && elev) lines.push(`ACC: ${acc} m   Elev: ${elev} m`);
  else if (acc) lines.push(`ACC: ${acc} m`);
  else if (elev) lines.push(`Elev: ${elev} m`);
  const note = fields.note?.trim();
  if (note) lines.push(`Note: ${note}`);
  for (const e of dedupeExtras(extras)) lines.push(e);
  return lines;
}

function drawStampInRect(
  ctx: CanvasRenderingContext2D,
  raw: RawImage,
  box: Box,
  fields: FieldMap,
  extras: string[],
  style: StyleOptions,
  label: string | undefined,
  styleHint: { backgroundStyle?: BackgroundStyle; textColor?: string } | undefined,
  seed: number,
): void {
  const W = raw.width;
  const H = raw.height;
  const rect = boxToRect(box, W, H);
  if (rect.w < 4 || rect.h < 4) return;
  const varianceInfo = backgroundVarianceInBox(raw.data, W, H, rect);
  const fgSampled = sampleForeground(raw.data, W, H, rect);

  // Inpaint the whole card first (removes old text and border).
  inpaintRect(ctx, rect, 'coons', seed, 0);

  let resolved: StyleChoice = style.backgroundStyle;
  if (resolved === 'auto') {
    const hint = styleHint?.backgroundStyle;
    if (hint) resolved = hint;
    else if (varianceInfo.variance < 150) resolved = 'solid';
    else if (varianceInfo.variance < 1100) resolved = 'semi-transparent';
    else resolved = 'transparent';
  }
  const lines = buildLinesForCard(fields, extras, label);
  if (resolved === 'clean-only') return;
  if (!lines.length) return;

  const opacity = Math.max(0, Math.min(1, style.boxOpacity));
  const fg = parseHexColor(style.textColor) ?? parseHexColor(styleHint?.textColor) ?? fgSampled;
  const isDarkBg = 0.299 * varianceInfo.bg.r + 0.587 * varianceInfo.bg.g + 0.114 * varianceInfo.bg.b < 128;
  const textColor = rgbCss(fg, 1);

  if (resolved === 'solid' || resolved === 'semi-transparent') {
    const alpha = (resolved === 'solid' ? 0.94 : 0.45) * opacity;
    ctx.save();
    const radius = Math.min(rect.w, rect.h) * 0.12;
    ctx.beginPath();
    roundRectPath(ctx, rect.x, rect.y, rect.w, rect.h, radius);
    ctx.fillStyle = rgbCss(varianceInfo.bg, alpha);
    ctx.fill();
    // Subtle card border only for solid cards on matching tones.
    if (resolved === 'solid' && opacity > 0.5) {
      ctx.strokeStyle = isDarkBg ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.12)';
      ctx.lineWidth = Math.max(1, rect.h * 0.01);
      ctx.stroke();
    }
    ctx.restore();
  }

  // Fit text into the card.
  const padX = Math.max(4, rect.w * 0.06);
  const padY = Math.max(3, rect.h * 0.06);
  const usableW = rect.w - padX * 2;
  const usableH = rect.h - padY * 2;
  const n = lines.length;
  let fs = Math.min((usableH / n) * 0.72, usableH * 0.4) * style.fontScale;
  fs = Math.max(8, fs);
  const lineH = fs * 1.28;
  ctx.font = `600 ${fs}px ${FONT_STACK}`;
  let widest = 1;
  for (const l of lines) widest = Math.max(widest, ctx.measureText(l).width);
  if (widest > usableW) fs *= usableW / widest;
  const totalH = n * fs * 1.28;
  if (totalH > usableH) fs *= usableH / totalH;
  fs = Math.max(7, fs);
  const lh = fs * 1.28;
  const blockH = n * lh;
  let y = rect.y + (rect.h - blockH) / 2 + (lh - fs) / 2;
  for (const line of lines) {
    drawText(ctx, {
      rect: { x: rect.x + padX, y, w: usableW, h: lh },
      text: line,
      fontSize: fs,
      color: textColor,
      weight: 600,
      clip: rect,
      baseline: 'top',
      shadow: true,
    });
    y += lh;
  }
}

function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
  ctx.lineTo(x + w, y + h - rr);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
  ctx.lineTo(x + rr, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
  ctx.lineTo(x, y + rr);
  ctx.quadraticCurveTo(x, y, x + rr, y);
  ctx.closePath();
}

interface TokenRegion {
  /** Inpaint rect in absolute pixels (ink bounds padded by 2px). */
  rect: { x: number; y: number; w: number; h: number };
  inkLeft: number;
  inkTop: number;
  inkBottom: number;
  fg: Rgb;
}

/**
 * Grow a loose OCR token rect to the real glyph extents of that single token by scanning
 * ink pixels in a padded window. The scan stops at the gap to the label and to a trailing
 * unit, so only the value token is erased and redrawn.
 */
function locateTokenRegion(
  raw: RawImage,
  rect: { x: number; y: number; w: number; h: number },
): TokenRegion | null {
  const W = raw.width;
  const H = raw.height;
  const hx = Math.max(8, Math.round(rect.h * 0.9));
  const vy = Math.max(6, Math.round(rect.h * 0.45));
  const rx0 = Math.max(0, Math.floor(rect.x) - hx);
  const ry0 = Math.max(0, Math.floor(rect.y) - vy);
  const rx1 = Math.min(W, Math.ceil(rect.x + rect.w) + hx);
  const ry1 = Math.min(H, Math.ceil(rect.y + rect.h) + vy);
  const rw = rx1 - rx0;
  const rh = ry1 - ry0;
  if (rw < 4 || rh < 4) return null;
  const lum = new Float32Array(rw * rh);
  const hist = new Uint32Array(256);
  for (let y = 0; y < rh; y++) {
    for (let x = 0; x < rw; x++) {
      const o = ((ry0 + y) * W + (rx0 + x)) * 4;
      const l = 0.299 * raw.data[o] + 0.587 * raw.data[o + 1] + 0.114 * raw.data[o + 2];
      lum[y * rw + x] = l;
      hist[Math.min(255, Math.max(0, Math.round(l)))]++;
    }
  }
  const total = rw * rh;
  let acc = 0;
  let p2 = 0;
  let med = 128;
  let p98 = 255;
  let medSet = false;
  let p2Set = false;
  for (let i = 0; i < 256; i++) {
    acc += hist[i];
    if (!p2Set && acc >= total * 0.02) {
      p2 = i;
      p2Set = true;
    }
    if (!medSet && acc >= total * 0.5) {
      med = i;
      medSet = true;
    }
    if (acc >= total * 0.98) {
      p98 = i;
      break;
    }
  }
  const span = Math.max(p98 - med, med - p2);
  const thresh = Math.max(20, Math.min(64, span * 0.32));
  const isInk = (x: number, y: number): boolean => Math.abs(lum[y * rw + x] - med) > thresh;
  const rowAt = (r: number, c0: number, c1: number): number => {
    if (r < 0 || r >= rh) return 0;
    let n = 0;
    for (let x = c0; x < c1; x++) if (isInk(x, r)) n++;
    return n;
  };
  const cx0 = Math.max(0, Math.floor(rect.x) - rx0 - hx);
  const cx1 = Math.min(rw, Math.ceil(rect.x + rect.w) - rx0 + hx);
  let cy = Math.max(0, Math.min(rh - 1, Math.round(rect.y + rect.h / 2) - ry0));
  if (rowAt(cy, cx0, cx1) === 0) {
    let found = -1;
    for (let d = 1; d <= vy; d++) {
      if (rowAt(cy - d, cx0, cx1) > 0) {
        found = cy - d;
        break;
      }
      if (rowAt(cy + d, cx0, cx1) > 0) {
        found = cy + d;
        break;
      }
    }
    if (found < 0) return null;
    cy = found;
  }
  let top = cy;
  let gaps = 0;
  for (let r = cy - 1; r >= 0; r--) {
    if (rowAt(r, cx0, cx1) > 0) {
      top = r;
      gaps = 0;
    } else {
      gaps++;
      if (gaps >= 2) break;
    }
  }
  let bot = cy;
  gaps = 0;
  for (let r = cy + 1; r < rh; r++) {
    if (rowAt(r, cx0, cx1) > 0) {
      bot = r;
      gaps = 0;
    } else {
      gaps++;
      if (gaps >= 2) break;
    }
  }
  const colHasInk = (c: number): boolean => {
    if (c < 0 || c >= rw) return false;
    for (let r = top; r <= bot; r++) if (isInk(c, r)) return true;
    return false;
  };
  const gapMax = Math.max(2, Math.round((bot - top + 1) * 0.16));
  const rxStart = Math.max(0, Math.min(rw - 1, Math.floor(rect.x) - rx0));
  const rxEnd = Math.max(0, Math.min(rw - 1, Math.ceil(rect.x + rect.w) - rx0 - 1));
  let anchorL = -1;
  for (let c = rxStart; c >= Math.max(0, cx0); c--) {
    if (colHasInk(c)) {
      anchorL = c;
      break;
    }
  }
  if (anchorL < 0) {
    for (let c = rxStart + 1; c <= Math.min(rw - 1, cx1); c++) {
      if (colHasInk(c)) {
        anchorL = c;
        break;
      }
    }
  }
  let anchorR = -1;
  for (let c = rxEnd; c < rw; c++) {
    if (colHasInk(c)) {
      anchorR = c;
      break;
    }
  }
  if (anchorR < 0) {
    for (let c = rxEnd - 1; c >= 0; c--) {
      if (colHasInk(c)) {
        anchorR = c;
        break;
      }
    }
  }
  if (anchorL < 0 || anchorR < 0) return null;
  if (anchorR < anchorL) {
    const t = anchorL;
    anchorL = anchorR;
    anchorR = t;
  }
  let left = anchorL;
  gaps = 0;
  for (let c = anchorL - 1; c >= 0; c--) {
    if (colHasInk(c)) {
      left = c;
      gaps = 0;
    } else {
      gaps++;
      if (gaps > gapMax) break;
    }
  }
  let right = anchorR;
  gaps = 0;
  for (let c = anchorR + 1; c < rw; c++) {
    if (colHasInk(c)) {
      right = c;
      gaps = 0;
    } else {
      gaps++;
      if (gaps > gapMax) break;
    }
  }
  let inkLeft = rw;
  let inkRight = -1;
  let inkTop = rh;
  let inkBottom = -1;
  for (let r = top; r <= bot; r++) {
    for (let c = left; c <= right; c++) {
      if (isInk(c, r)) {
        if (c < inkLeft) inkLeft = c;
        if (c > inkRight) inkRight = c;
        if (r < inkTop) inkTop = r;
        if (r > inkBottom) inkBottom = r;
      }
    }
  }
  if (inkRight < inkLeft || inkBottom < inkTop) return null;
  const inks: { d: number; r: number; g: number; b: number }[] = [];
  for (let r = inkTop; r <= inkBottom; r++) {
    for (let c = inkLeft; c <= inkRight; c++) {
      if (!isInk(c, r)) continue;
      const o = ((ry0 + r) * W + (rx0 + c)) * 4;
      inks.push({
        d: Math.abs(lum[r * rw + c] - med),
        r: raw.data[o],
        g: raw.data[o + 1],
        b: raw.data[o + 2],
      });
    }
  }
  if (inks.length === 0) return null;
  inks.sort((a, b) => b.d - a.d);
  const n = Math.max(1, Math.floor(inks.length * 0.3));
  let fr = 0;
  let fgc = 0;
  let fb = 0;
  for (let i = 0; i < n; i++) {
    fr += inks[i].r;
    fgc += inks[i].g;
    fb += inks[i].b;
  }
  const padPx = 2;
  const ax0 = Math.max(0, inkLeft + rx0 - padPx);
  const ay0 = Math.max(0, inkTop + ry0 - padPx);
  const ax1 = Math.min(W, inkRight + rx0 + 1 + padPx);
  const ay1 = Math.min(H, inkBottom + ry0 + 1 + padPx);
  return {
    rect: { x: ax0, y: ay0, w: ax1 - ax0, h: ay1 - ay0 },
    inkLeft: inkLeft + rx0,
    inkTop: inkTop + ry0,
    inkBottom: inkBottom + ry0,
    fg: { r: Math.round(fr / n), g: Math.round(fgc / n), b: Math.round(fb / n) },
  };
}

function replaceTokenBox(
  ctx: CanvasRenderingContext2D,
  raw: RawImage,
  box: Box,
  newText: string,
  style: StyleOptions,
  seed: number,
): void {
  const W = raw.width;
  const H = raw.height;
  const baseRect = boxToRect(box, W, H);
  if (baseRect.w < 2 || baseRect.h < 2) return;
  const region = locateTokenRegion(raw, baseRect);
  if (!region) return;
  const rect = region.rect;
  // Uniform card vs textured background.
  const cardRect = {
    x: Math.max(0, rect.x - rect.w),
    y: Math.max(0, rect.y - rect.h),
    w: Math.min(W - Math.max(0, rect.x - rect.w), rect.w * 3),
    h: Math.min(H - Math.max(0, rect.y - rect.h), rect.h * 3),
  };
  const info = backgroundVarianceInBox(raw.data, W, H, cardRect);
  const uniform = info.variance < 180;
  inpaintRect(ctx, rect, uniform ? 'gradient' : 'column', seed, 0);
    // Prefer the token's own measured ink colour; the cluster-level colour hint samples the
  // whole half-frame and can be muted by the scene behind the card.
  const fg = parseHexColor(style.textColor) ?? region.fg;

  // Anchor at the measured ink left edge and baseline; size from the cap height.
  const capH = Math.max(4, region.inkBottom - region.inkTop + 1);
  let fs = ((capH - 1) / 0.73) * style.fontScale;
  fs = Math.max(7, Math.min(fs, rect.h * 1.35));
  const tx = region.inkLeft;
  const baseline = region.inkBottom + 1;
  const clip = {
    x: Math.max(0, rect.x - 1),
    y: Math.max(0, rect.y - 1),
    w: rect.w + 2,
    h: rect.h + 2,
  };
  const availW = Math.max(4, rect.x + rect.w - tx);
  drawText(ctx, {
    rect: { x: tx, y: baseline, w: availW, h: fs },
    text: newText,
    fontSize: fs,
    color: rgbCss(fg, 1),
    weight: 600,
    clip,
    baseline: 'alphabetic',
    shadow: false,
    autoShrink: true,
  });
}

/** Render the edit plan onto a fresh canvas. Pure canvas work; no EXIF here. */
export function renderPlanToCanvas(bitmap: ImageBitmap | HTMLImageElement, width: number, height: number, plan: RenderPlan): HTMLCanvasElement {
  const canvas = canvasFromBitmap(bitmap, width, height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2D canvas not available');
  const raw = rawFromCanvas(canvas);
  let seed = 11;

  const kept = plan.clusters.find((c) => c.side === plan.primarySide);

  // 1. Remove cards (duplicate box inpaint: bilinear boundary interpolation + subtle grain + 4px feather).
  const removeRaw: Box[] = [...plan.removalBoxes];
  if (plan.removedCluster) removeRaw.push(expandRemovalBox(plan.removedCluster.box, width, height));
  const removeSet: Box[] = [];
  for (const b of removeRaw) {
    const nb = normalizeBox(b);
    if (!removeSet.some((x) => boxesEqual(x, nb, 0.004))) removeSet.push(nb);
  }
  for (const b of removeSet) {
    const rect = boxToRect(clampBox(b), width, height);
    inpaintRect(ctx, rect, 'coons', seed++, 4);
  }

  // 2. Primary card.
  if (kept || plan.movedStampBox) {
    const cardBox = plan.movedStampBox ?? kept?.box;
    if (plan.editMethod === 'surgical' && !plan.movedStampBox && kept) {
      const words = kept.words ?? [];
      for (const f of FIELDS) {
        if (plan.actions[f] !== 'update') continue;
        const value = plan.final[f];
        if (value == null || String(value).trim() === '') continue;
        const m = words.length ? locateValue(words, f) : null;
        if (!m) continue; // no confident token: leave untouched
        replaceTokenBox(ctx, raw, m.box, String(value), plan.style, seed++);
      }
    } else if (cardBox) {
      const fields = plan.final;
      const fieldLines = buildLinesForCard(
        Object.fromEntries(FIELDS.map((f) => [f, plan.final[f] ?? ''])),
        [],
      );
      const extras = extrasFromRaw(kept?.rawText ?? '', fieldLines);
      drawStampInRect(
        ctx,
        raw,
        cardBox,
        fields,
        extras,
        plan.style,
        kept?.locationText ?? plan.stampLabel,
        kept ? { backgroundStyle: kept.backgroundStyle, textColor: kept.textColor } : undefined,
        seed++,
      );
    }
  }

  // 3. Extra "New Stamp" boxes.
  for (const eb of plan.extraStampBoxes) {
    drawStampInRect(
      ctx,
      raw,
      eb.box,
      plan.final,
      [],
      plan.style,
      eb.label ?? plan.stampLabel,
      undefined,
      seed++,
    );
  }
  return canvas;
}

// ---------------------------------------------------------------------------
// Exif + record assembly
// ---------------------------------------------------------------------------

function exifFieldsToMap(exif: ExifSummary): FieldMap {
  const out: FieldMap = {};
  if (exif.dateTimeOriginal) {
    const m = exif.dateTimeOriginal.match(/^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
    if (m) {
      out.date = formatDisplayDate({ year: +m[1], month: +m[2], day: +m[3] });
      out.time = formatDisplayTime({ h: +m[4], m: +m[5], s: +m[6] });
    }
  }
  if (exif.gpsLatitude != null) out.latitude = String(exif.gpsLatitude);
  if (exif.gpsLongitude != null) out.longitude = String(exif.gpsLongitude);
  if (exif.gpsAccuracy != null) out.accuracy = String(exif.gpsAccuracy);
  if (exif.gpsAltitude != null) out.elevation = String(exif.gpsAltitude);
  return out;
}

function ruleLabel(rule: DoubleRule): string {
  switch (rule) {
    case 'remove-left-keep-right':
      return 'Remove Left, Keep Right';
    case 'keep-left-remove-right':
      return 'Keep Left, Remove Right';
    default:
      return 'Edit Left Only';
  }
}

function removeSideFor(rule: DoubleRule): Side | null {
  if (rule === 'remove-left-keep-right') return 'left';
  if (rule === 'keep-left-remove-right') return 'right';
  return null;
}

function primarySideFor(rule: DoubleRule): Side {
  if (rule === 'remove-left-keep-right') return 'right';
  return 'left';
}

function clusterScore(c: WatermarkCluster): number {
  let score = 0;
  for (const f of FIELDS) if (c.fields[f]) score += 2;
  score += c.words?.length ?? 0;
  return score;
}

function clusterHasContent(c: WatermarkCluster): boolean {
  // A card counts as real content only when OCR read fields/words on it.
  // An empty heuristic box alone does not make a photo "double watermark".
  return clusterScore(c) > 0;
}

function chooseSides(
  clusters: WatermarkCluster[],
  rule: DoubleRule,
): { primarySide: Side; hasDouble: boolean; removeSide: Side | null } {
  const left = clusters.find((c) => c.side === 'left');
  const right = clusters.find((c) => c.side === 'right');
  const hasDouble = !!left && !!right && clusterHasContent(left) && clusterHasContent(right);
  if (hasDouble) {
    return { primarySide: primarySideFor(rule), hasDouble: true, removeSide: removeSideFor(rule) };
  }
  if (left && right) {
    return { primarySide: clusterScore(right) >= clusterScore(left) ? 'right' : 'left', hasDouble: false, removeSide: null };
  }
  if (left) return { primarySide: 'left', hasDouble: false, removeSide: null };
  if (right) return { primarySide: 'right', hasDouble: false, removeSide: null };
  return { primarySide: 'right', hasDouble: false, removeSide: null };
}

function defaultBoxes(
  clusters: WatermarkCluster[],
  primarySide: Side,
  hasDouble: boolean,
  removeSide: Side | null,
  width: number,
  height: number,
): EditBox[] {
  const boxes: EditBox[] = [];
  const primary = clusters.find((c) => c.side === primarySide);
  if (primary) {
    boxes.push({ id: `stamp-${primarySide}`, kind: 'new-stamp', box: primary.box, side: primarySide });
  }
  if (hasDouble && removeSide) {
    const rem = clusters.find((c) => c.side === removeSide);
    if (rem) {
      boxes.push({
        id: `remove-${removeSide}`,
        kind: 'remove-wm',
        box: expandRemovalBox(rem.box, width, height),
        side: removeSide,
      });
    }
  }
  return boxes;
}

/**
 * Grow a text/card box to the full visual card boundary for removal:
 * covers the card padding, border and rounded corners, clamped to the photo and its half.
 */
export function expandRemovalBox(box: Box, width: number, height: number): Box {
  const n = normalizeBox(box);
  const cardHpx = Math.max(24, n.h * height);
  const padX = (cardHpx * 0.36) / Math.max(1, width);
  const padY = (cardHpx * 0.16) / Math.max(1, height);
  let b = padBox(n, padX, padY);
  const side: Side = n.x + n.w / 2 < 0.5 ? 'left' : 'right';
  if (side === 'left' && b.x + b.w > 0.5) b = { ...b, w: Math.max(0.001, 0.5 - b.x) };
  if (side === 'right' && b.x < 0.5) {
    const right = b.x + b.w;
    b = { ...b, x: 0.5, w: Math.max(0.001, Math.min(0.5, right - 0.5)) };
  }
  return clampBox(b);
}

/** Slightly inflate an OCR token box in pixels so loose tesseract bboxes cover full glyphs. */
function inflateTokenBox(box: Box, width: number, height: number, dx = 6, dy = 4): Box {
  return clampBox({
    x: box.x - dx / Math.max(1, width),
    y: box.y - dy / Math.max(1, height),
    w: box.w + (2 * dx) / Math.max(1, width),
    h: box.h + (2 * dy) / Math.max(1, height),
  });
}

export function boxesEqual(a: Box, b: Box, eps = 0.02): boolean {
  return (
    Math.abs(a.x - b.x) <= eps &&
    Math.abs(a.y - b.y) <= eps &&
    Math.abs(a.w - b.w) <= eps &&
    Math.abs(a.h - b.h) <= eps
  );
}

// ---------------------------------------------------------------------------
// OCR cache, AI call, editor overrides
// ---------------------------------------------------------------------------

interface OcrCacheEntry {
  clusters: WatermarkCluster[];
  engine: 'local' | 'heuristic';
  exactCount: number;
  rawText: string;
}
const ocrCache = new Map<string, OcrCacheEntry>();

export interface PhotoOverride {
  editMethod?: EditMethod;
  style?: StyleOptions;
  doubleRule?: DoubleRule;
  keepOriginalOverride?: boolean;
  boxes?: EditBox[];
  fieldOverrides?: FieldMap;
  stampLabel?: string;
  removeSecond?: boolean;
}

export interface AiBudget {
  used: number;
  max: number;
}

export interface ProcessBatchOptions {
  zipBytes: Uint8Array;
  excelRows: ExcelRecord[];
  doubleRule: DoubleRule;
  editMethod: EditMethod;
  block?: string;
  site?: string;
  activity?: string;
  aiConfigured: boolean;
  aiBudget?: AiBudget;
  overrides?: Map<string, PhotoOverride>;
  /** Preloaded photos from loadZipPhotos. When omitted, the ZIP is read inside processBatch. */
  photos?: LoadedPhoto[];
  /** Return true to stop the run: no new photo starts and late results are not reported. */
  isCancelled?: () => boolean;
  /** Photos processed at the same time. Defaults to the OCR worker pool size. */
  concurrency?: number;
  log?: (level: LogLine['level'], text: string) => void;
  onProgress?: (done: number, total: number, stage: string) => void;
  onRecord?: (record: PhotoRecord) => void;
}

export interface LoadedPhoto {
  path: string;
  filename: string;
  bytes: Uint8Array;
  /** Object URL of the original JPEG, created once at load time. */
  beforeUrl: string;
}

/**
 * Stage 1: read the ZIP and list its JPEG photos with preview URLs. No OCR, no edits.
 * Throws when the archive cannot be read.
 */
export async function loadZipPhotos(zipBytes: Uint8Array): Promise<LoadedPhoto[]> {
  const zip = await JSZip.loadAsync(zipBytes);
  const entries: { path: string; file: JSZip.JSZipObject }[] = [];
  zip.forEach((relPath, file) => {
    if (file.dir) return;
    if (!/\.(jpe?g)$/i.test(relPath)) return;
    entries.push({ path: relPath.replace(/\\/g, '/'), file });
  });
  entries.sort((a, b) => a.path.localeCompare(b.path));
  const out: LoadedPhoto[] = new Array(entries.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(4, entries.length)) }, async () => {
    while (true) {
      const i = cursor++;
      if (i >= entries.length) return;
      const e = entries[i];
      const bytes = new Uint8Array(await e.file.async('uint8array'));
      out[i] = {
        path: e.path,
        filename: e.path.split('/').pop() ?? e.path,
        bytes,
        beforeUrl: URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' })),
      };
    }
  });
  await Promise.all(runners);
  return out;
}

async function runLocalOcr(bitmap: ImageBitmap, canvas: HTMLCanvasElement): Promise<OcrCacheEntry> {
  const raw = rawFromCanvas(canvas);
  try {
    const res = await runWorkerOcr(raw.data, raw.width, raw.height);
    const clusters = res.clusters.map((c) => {
      // Expand each value token box to the card boundary where words exist.
      if (c.words && c.words.length) {
        let valueBox: Box | null = null;
        for (const f of FIELDS) {
          const m = locateValue(c.words, f);
          if (m) {
            valueBox = m.box;
            break;
          }
        }
        if (valueBox) {
          const expanded = expandToCard(valueBox, c.words, c.side);
          return { ...c, box: unionBoxes([expanded, c.box]) };
        }
      }
      return c;
    });
    return {
      clusters,
      engine: res.engine,
      exactCount: res.exactCount,
      rawText: clusters.map((c) => c.rawText).filter(Boolean).join('\n'),
    };
  } catch (err) {
    // Worker failed (e.g. tesseract CDN unreachable): pixel heuristic fallback on the main thread.
    console.warn('[OCR] worker failed, using pixel heuristic fallback:', err);
    const clusters = heuristicDetect(raw);
    return {
      clusters,
      engine: 'heuristic',
      exactCount: 0,
      rawText: '',
    };
  }
}

interface AiClusterRaw {
  side?: string;
  box_2d?: unknown;
  rawText?: string;
  locationText?: string;
  backgroundStyle?: WatermarkCluster['backgroundStyle'];
  textColor?: string;
  [k: string]: unknown;
}

/** Convert normalized band-space AI clusters into full-image clusters. */
function mapAiClusters(rawList: AiClusterRaw[]): WatermarkCluster[] {
  const out: WatermarkCluster[] = [];
  for (const raw of rawList) {
    const b = Array.isArray(raw.box_2d) ? raw.box_2d : [0, 0, 1, 1];
    const bx = Number(b[0]) || 0;
    const by = Number(b[1]) || 0;
    const bw = Number(b[2]) || 0;
    const bh = Number(b[3]) || 0;
    const box: Box = clampBox({
      x: clamp01(bx),
      y: clamp01(0.55 + by * 0.45),
      w: clamp01(bw),
      h: clamp01(bh * 0.45),
    });
    const fields: FieldMap = {};
    for (const f of FIELDS) {
      const v = raw[f];
      if (v != null && String(v).trim() !== '') fields[f] = String(v).trim();
    }
    const rawText = String(raw.rawText ?? '');
    const lines = splitRawText(rawText);
    out.push({
      side: raw.side === 'left' ? 'left' : raw.side === 'right' ? 'right' : box.x + box.w / 2 < 0.5 ? 'left' : 'right',
      box,
      fields,
      rawText: rawText || lines.join('\n'),
      lines,
      locationText: raw.locationText ? String(raw.locationText) : undefined,
      backgroundStyle: raw.backgroundStyle,
      textColor: raw.textColor ? String(raw.textColor) : undefined,
      engine: 'ai',
      exact: FIELDS.every((f) => !!fields[f]),
    });
  }
  return out;
}

/** Single-photo AI OCR (editor inspector button). Sends only the bottom 45% band. */
async function callAiOcrSingle(bitmap: ImageBitmap, width: number, height: number): Promise<WatermarkCluster[]> {
  const bandTop = Math.floor(height * 0.55);
  const bandH = height - bandTop;
  const scale = Math.min(1, 768 / Math.max(1, width));
  const cw = Math.max(1, Math.round(width * scale));
  const ch = Math.max(1, Math.round(bandH * scale));
  const c = document.createElement('canvas');
  c.width = cw;
  c.height = ch;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (!ctx) return [];
  ctx.drawImage(bitmap, 0, bandTop, width, bandH, 0, 0, cw, ch);
  // Only the bottom 45% band is sent. The full frame never leaves the browser.
  const dataUrl = c.toDataURL('image/jpeg', 0.78);
  const resp = await fetch(ocrMode === 'gpu' ? '/api/gpu/ocr' : '/api/gemini/ocr', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ image: dataUrl, mimeType: 'image/jpeg', band: true }),
  });
  if (!resp.ok) throw new Error(`AI OCR HTTP ${resp.status}`);
  const json = await resp.json();
  return mapAiClusters(json.clusters ?? []);
}

// ---------------------------------------------------------------------------
// Turbo AI OCR: batched requests + content cache
// ---------------------------------------------------------------------------

export type OcrMode = 'api' | 'gpu';
let ocrMode: OcrMode = 'api';

/** The server /api/health response selects the OCR mode. API is the default. */
export function setOcrMode(mode: unknown): void {
  ocrMode = mode === 'gpu' ? 'gpu' : 'api';
}


/** Counters used by the Turbo stats panel. */
export const turboStats = {
  aiModelCalls: 0,
  aiPhotosSent: 0,
  aiPhotosResolved: 0,
  aiCacheHits: 0,
  ocrCacheHits: 0,
  ocrDone: 0,
  skippedKeepOriginal: 0,
};

export function resetTurboStats(): void {
  turboStats.aiModelCalls = 0;
  turboStats.aiPhotosSent = 0;
  turboStats.aiPhotosResolved = 0;
  turboStats.aiCacheHits = 0;
  turboStats.ocrCacheHits = 0;
  turboStats.ocrDone = 0;
  turboStats.skippedKeepOriginal = 0;
}

const AI_BATCH_MAX = 8;
const AI_FLUSH_MS = 200;
interface AiJob {
  key: string;
  dataUrl: string;
  resolve: (clusters: WatermarkCluster[]) => void;
  reject: (e: Error) => void;
}
const aiQueue: AiJob[] = [];
const aiResultCache = new Map<string, WatermarkCluster[]>();
let aiTimer: number | null = null;
let aiFlushing = false;

function hashString(s: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 + c, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(36)}${h2.toString(36)}${s.length.toString(36)}`;
}

/** Small bottom-band JPEG (512px wide, q72) used for batched AI OCR. */
function aiBandDataUrl(bitmap: ImageBitmap, width: number, height: number): string {
  const bandTop = Math.floor(height * 0.55);
  const bandH = height - bandTop;
  const scale = Math.min(1, 512 / Math.max(1, width));
  const cw = Math.max(1, Math.round(width * scale));
  const ch = Math.max(1, Math.round(bandH * scale));
  const c = document.createElement('canvas');
  c.width = cw;
  c.height = ch;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (!ctx) return '';
  ctx.drawImage(bitmap, 0, bandTop, width, bandH, 0, 0, cw, ch);
  return c.toDataURL('image/jpeg', 0.72);
}

function scheduleAiFlush(): void {
  if (aiTimer !== null || aiFlushing) return;
  aiTimer = window.setTimeout(() => {
    aiTimer = null;
    void flushAiQueue();
  }, AI_FLUSH_MS);
}

async function flushAiQueue(): Promise<void> {
  if (aiFlushing || aiQueue.length === 0) return;
  aiFlushing = true;
  const batch = aiQueue.splice(0, AI_BATCH_MAX);
  try {
    turboStats.aiPhotosSent += batch.length;
    const resp = await fetch(ocrMode === 'gpu' ? '/api/gpu/ocr/batch' : '/api/gemini/ocr/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: batch.map((j, i) => ({ id: String(i), image: j.dataUrl, mimeType: 'image/jpeg', band: true })),
      }),
    });
    if (!resp.ok) throw new Error(`AI batch HTTP ${resp.status}`);
    const json = await resp.json();
    // Both routes report modelCalls (API calls); the GPU route also reports gpuCalls.
    turboStats.aiModelCalls += (Number(json.gpuCalls) || 0) + (Number(json.modelCalls) || 0);
    const byId = new Map<string, AiClusterRaw[]>();
    for (const r of Array.isArray(json.results) ? json.results : []) {
      byId.set(String(r.id), Array.isArray(r.clusters) ? r.clusters : []);
    }
    batch.forEach((job, i) => {
      const mapped = mapAiClusters(byId.get(String(i)) ?? []);
      if (mapped.length) {
        aiResultCache.set(job.key, mapped);
        turboStats.aiPhotosResolved++;
      }
      job.resolve(mapped);
    });
  } catch (err) {
    turboStats.aiModelCalls++;
    const e = err instanceof Error ? err : new Error(String(err));
    for (const job of batch) job.reject(e);
  } finally {
    aiFlushing = false;
    if (aiQueue.length >= AI_BATCH_MAX) void flushAiQueue();
    else if (aiQueue.length > 0) scheduleAiFlush();
  }
}

/** Ask for AI OCR of one photo. Requests are grouped so one model call serves up to 8 photos. */
function requestAiOcr(bitmap: ImageBitmap, width: number, height: number): Promise<WatermarkCluster[]> {
  const dataUrl = aiBandDataUrl(bitmap, width, height);
  if (!dataUrl) return Promise.resolve([]);
  const key = hashString(dataUrl);
  const hit = aiResultCache.get(key);
  if (hit) {
    turboStats.aiCacheHits++;
    return Promise.resolve(hit);
  }
  return new Promise((resolve, reject) => {
    aiQueue.push({ key, dataUrl, resolve, reject });
    if (aiQueue.length >= AI_BATCH_MAX) void flushAiQueue();
    else scheduleAiFlush();
  });
}

// ---------------------------------------------------------------------------
// processBatch
// ---------------------------------------------------------------------------

export async function processBatch(opts: ProcessBatchOptions): Promise<PhotoRecord[]> {
  const log = opts.log ?? (() => undefined);
  const photos = opts.photos ?? (await loadZipPhotos(opts.zipBytes));
  const total = photos.length;
  const budget = opts.aiBudget ?? { used: 0, max: 0 };
  if (budget.max <= 0) budget.max = total < 5 ? 1 : Math.max(1, Math.floor(total / 5));
  const concurrency = Math.max(1, Math.min(Math.max(1, total), opts.concurrency ?? OCR_POOL_SIZE));
  const results: (PhotoRecord | undefined)[] = new Array(total);
  let next = 0;
  let done = 0;
  let lastStage = 'Processing';
  let lastStageAt = 0;
  const reportStage = (stage: string, force = false): void => {
    const now = Date.now();
    if (!force && now - lastStageAt < 120) return;
    lastStage = stage;
    lastStageAt = now;
    opts.onProgress?.(done, total, lastStage);
  };

  const makeFailed = (photo: LoadedPhoto, err: unknown): PhotoRecord => ({
    id: photo.path,
    originalPath: photo.path,
    filename: photo.filename,
    outputPath: photo.path,
    matched: false,
    width: 0,
    height: 0,
    originalBytes: photo.bytes,
    outputBytes: photo.bytes,
    beforeUrl: photo.beforeUrl,
    afterUrl: photo.beforeUrl,
    before: {},
    exifBefore: {},
    excel: {},
    final: {},
    actions: reconcile({}, {}),
    diff: {
      date: 'kept', time: 'kept', latitude: 'kept', longitude: 'kept', accuracy: 'kept', elevation: 'kept', note: 'kept',
    },
    clusters: [],
    primarySide: 'right',
    hasDouble: false,
    boxes: [],
    duplicateBox: false,
    flags: [{ code: 'FAILED', message: String(err) }],
    phoneStorage: false,
    phoneReasons: [],
    doubleRule: opts.doubleRule,
    editMethod: opts.editMethod,
    style: defaultStyle(),
    status: 'failed',
    error: String(err),
    byteIdentical: true,
    updatedFields: [],
    unchangedFields: [...FIELDS],
    exifUpdatedTags: [],
    ocrEngine: 'none',
    ocrExact: false,
    aiUsed: false,
    ocrRawText: '',
    originalMetadataPreserved: true,
  });

  const runner = async (): Promise<void> => {
    while (true) {
      if (opts.isCancelled?.()) return;
      const idx = next++;
      if (idx >= total) return;
      const photo = photos[idx];
      reportStage(`Processing ${photo.filename}`, true);
      let rec: PhotoRecord;
      try {
        const fileStub = { async: async (_type: 'uint8array') => photo.bytes };
        rec = await processOne(null, photo.path, fileStub as unknown as JSZip.JSZipObject, {
          ...opts,
          aiBudget: budget,
          total,
          index: idx,
          loadedBytes: photo.bytes,
          loadedBeforeUrl: photo.beforeUrl,
        });
      } catch (err) {
        rec = makeFailed(photo, err);
        log('error', `Failed ${photo.path}: ${String(err)}`);
      }
      if (opts.isCancelled?.()) return;
      results[idx] = rec;
      done++;
      opts.onRecord?.(rec);
      reportStage(`Processed ${rec.filename}`, true);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => runner()));
  if (!opts.isCancelled?.()) opts.onProgress?.(total, total, 'Done');
  return results.filter((r): r is PhotoRecord => !!r);
}

interface OneOptions extends ProcessBatchOptions {
  aiBudget: AiBudget;
  total: number;
  index: number;
  loadedBytes?: Uint8Array;
  loadedBeforeUrl?: string;
}

async function processOne(
  _zip: JSZip | null,
  path: string,
  file: JSZip.JSZipObject,
  opts: OneOptions,
): Promise<PhotoRecord> {
  const log = opts.log ?? (() => undefined);
  const filename = path.split('/').pop() ?? path;
  const originalBytes = opts.loadedBytes ?? new Uint8Array(await file.async('uint8array'));
  const originalRef = originalBytes;
  const blob = blobFromBytes(originalBytes, 'image/jpeg');
  const beforeUrl = opts.loadedBeforeUrl ?? URL.createObjectURL(blob);
  const bitmap = await createImageBitmap(blob);
  const width = bitmap.width;
  const height = bitmap.height;
  const canvas = canvasFromBitmap(bitmap, width, height);

  const override = opts.overrides?.get(path);
  const method: EditMethod = override?.editMethod ?? opts.editMethod;
  const rule: DoubleRule = override?.doubleRule ?? opts.doubleRule;
  const style: StyleOptions = { ...defaultStyle(), ...(override?.style ?? {}) };

  // --- EXIF + phone storage ---
  const exif = readExifSummary(originalBytes);
  const exifBefore = exifFieldsToMap(exif);
  const match = matchPhoto(
    { filename, block: opts.block, site: opts.site, activity: opts.activity ?? undefined },
    opts.excelRows,
  );
  const row = match.record;
  const excelFields: FieldMap = row ? { ...row.fields } : {};
  const phoneBase = detectPhoneStorage(filename, path, exif, row?.keepOriginal ?? false);
  const keepEffective =
    override?.keepOriginalOverride !== undefined ? override.keepOriginalOverride : phoneBase.flagged;

  // --- OCR: skipped for keep-original photos, because they stay byte-identical anyway ---
  const cacheKey = `${path}:${originalBytes.length}`;
  let ocr: OcrCacheEntry = {
    clusters: [],
    engine: 'heuristic',
    exactCount: 0,
    rawText: '',
  };
  let aiUsed = false;
  const clustersForExtras: WatermarkCluster[] = [];
  if (keepEffective) {
    turboStats.skippedKeepOriginal++;
  } else if (ocrCache.has(cacheKey)) {
    ocr = ocrCache.get(cacheKey) as OcrCacheEntry;
    turboStats.ocrCacheHits++;
  } else {
    log('info', `OCR ${path} (local)`);
    ocr = await runLocalOcr(bitmap, canvas);
    ocrCache.set(cacheKey, ocr);
    turboStats.ocrDone++;
  }

  // --- AI OCR: batched. Runs only when local OCR missed a field, never for skipped photos ---
  const localExact = ocr.clusters.some((c) => c.exact === true && FIELDS.every((f) => !!c.fields[f]));
  let clusters: WatermarkCluster[] = ocr.clusters.map((c) => ({ ...c }));
  if (!keepEffective && !localExact && opts.aiConfigured) {
    try {
      const aiClusters = await requestAiOcr(bitmap, width, height);
      if (aiClusters.length) {
        opts.aiBudget.used++;
        aiUsed = true;
        log('info', `OCR ${path} (AI) returned ${aiClusters.length} cluster(s)`);
        // Merge: local clusters with words win geometry; AI fills missing fields.
        for (const ac of aiClusters) {
          const local = clusters.find((c) => c.side === ac.side);
          if (!local) {
            clusters.push(ac);
          } else if (local.words && local.words.length) {
            const merged: FieldMap = { ...ac.fields, ...local.fields };
            // local fields win; only fill gaps
            const filled: FieldMap = { ...local.fields };
            for (const f of FIELDS) {
              if (!filled[f] && ac.fields[f]) filled[f] = ac.fields[f];
            }
            void merged;
            local.fields = filled;
            local.rawText = local.rawText || ac.rawText;
            local.exact = local.exact || ac.exact;
            if (local.backgroundStyle == null) local.backgroundStyle = ac.backgroundStyle;
            if (!local.textColor) local.textColor = ac.textColor;
          } else {
            // No local words on this side: use AI cluster.
            local.box = ac.box;
            local.fields = { ...ac.fields };
            local.rawText = ac.rawText;
            local.lines = ac.lines;
            local.locationText = local.locationText ?? ac.locationText;
            local.backgroundStyle = local.backgroundStyle ?? ac.backgroundStyle;
            local.textColor = local.textColor ?? ac.textColor;
            local.exact = ac.exact;
            local.engine = 'ai';
          }
        }
      }
    } catch (err) {
      log('warn', `AI OCR skipped for ${path}: ${String(err)}`);
    }
  }
  clustersForExtras.push(...clusters);

  // --- Sides ---
  const { primarySide, hasDouble, removeSide } = chooseSides(clusters, rule);
  const keptCluster = clusters.find((c) => c.side === primarySide);
  const before: FieldMap = { ...(keptCluster?.fields ?? {}) };

  // Token boxes for surgical mode.
  const tokenBoxes: Partial<Record<Field, Box>> = {};
  if (keptCluster?.words?.length) {
    for (const f of FIELDS) {
      if (before[f] == null) continue;
      const m = locateValue(keptCluster.words, f);
      if (m && m.confidence >= 0.45) tokenBoxes[f] = inflateTokenBox(m.box, width, height);
    }
  }

  // --- Reconcile ---
  const unparseable: Partial<Record<Field, boolean>> = {};
  for (const f of FIELDS) {
    if (isUnparseableField(f, excelFields[f])) unparseable[f] = true;
  }
  let actions: FieldActions = reconcile(before, excelFields, {
    phoneStorage: keepEffective,
    unmatched: !row,
    unparseable,
  });
  if (method === 'surgical' && !keepEffective) {
    for (const f of FIELDS) {
      if (actions[f] === 'update' && !tokenBoxes[f]) {
        actions[f] = 'issue-preserved';
      }
    }
  }

  // --- Editor overrides ---
  const baseFinal = buildFinalFields(before, excelFields, actions);
  const finalMap: FieldMap = { ...baseFinal };
  if (override?.fieldOverrides) {
    for (const f of FIELDS) {
      const ov = override.fieldOverrides[f];
      if (ov == null) continue;
      const val = String(ov).trim();
      if (!val) continue;
      if (val !== (baseFinal[f] ?? '')) {
        finalMap[f] = val;
        if (!keepEffective) actions = { ...actions, [f]: 'update' };
      }
    }
  }
  const stampLabel = override?.stampLabel;

  // --- Boxes ---
  const defBoxes = defaultBoxes(clusters, primarySide, hasDouble, removeSide, width, height);
  let boxes: EditBox[] = override?.boxes ? override.boxes.map((b) => ({ ...b, box: normalizeBox(b.box) })) : defBoxes;
  const removeSecond = override?.removeSecond ?? (hasDouble && removeSide != null);
  const removedCluster = hasDouble && removeSide ? clusters.find((c) => c.side === removeSide) : undefined;

  const linkedStamp = boxes.find((b) => b.kind === 'new-stamp' && b.id === `stamp-${primarySide}`);
  const extraStampBoxes = boxes.filter((b) => b.kind === 'new-stamp' && b.id !== `stamp-${primarySide}`);
  const linkedMoved = !!(linkedStamp && keptCluster && !boxesEqual(linkedStamp.box, keptCluster.box, 0.025));
  const movedStampBox = linkedMoved ? linkedStamp!.box : null;
  const removalBoxes = boxes.filter((b) => b.kind === 'remove-wm').map((b) => b.box);
  if (removedCluster && removeSecond && removeSide) {
    // Make sure the removed card is covered even if the operator hid the linked box.
    removalBoxes.push(removedCluster.box);
  }
  const hasRemoval = removalBoxes.length > 0 && !keepEffective;
  const hasStampWork = extraStampBoxes.length > 0 || linkedMoved;

  // --- Untouched? Return original bytes by reference ---
  const untouched = keepEffective || (!hasRemoval && !hasStampWork && hasNoUpdates(actions));
  const updated = updatedFields(actions);
  const unchanged = untouchedFields(actions);
  const excelChanged = updated.length > 0;

  // --- Flags ---
  const flags: Flag[] = [];
  if (hasDouble) {
    flags.push({
      code: 'DOUBLE_WATERMARK',
      message: `Two watermark cards found. Rule: ${ruleLabel(rule)}.`,
    });
  }
  if (phoneBase.flagged) {
    flags.push({
      code: 'PHONE_STORAGE',
      message:
        phoneBase.reasons.join('; ') + (override?.keepOriginalOverride === false ? ' (override cleared: editing allowed)' : ''),
    });
  }
  if (!row) {
    flags.push({ code: 'UNMATCHED', message: match.reason ?? 'No Excel row matched this photo.' });
  }
  const latLngMismatch =
    (excelFields.latitude != null && norm(excelFields.latitude) !== norm(before.latitude)) ||
    (excelFields.longitude != null && norm(excelFields.longitude) !== norm(before.longitude));
  if (latLngMismatch) {
    flags.push({ code: 'GPS_MISMATCH', message: 'Excel latitude/longitude differs from the watermark.' });
  }
  const usedFallback = clusters.some((c) => c.engine === 'heuristic') || ocr.engine === 'heuristic';
  if (usedFallback && !aiUsed) {
    flags.push({ code: 'OCR_FALLBACK', message: 'Local OCR found no confident text; pixel heuristic fallback used.' });
  }
  if (aiUsed) {
    flags.push({ code: 'AI_OCR', message: 'AI OCR contributed to this photo.' });
  }

  // --- Render ---
  let outputBytes: Uint8Array = originalRef;
  let byteIdentical = true;
  let status: PhotoRecord['status'] = 'skipped';
  let exifUpdatedTags: string[] = [];
  let error: string | undefined;
  let afterUrl = beforeUrl;

  if (!untouched) {
    const plan: RenderPlan = {
      before,
      final: finalMap,
      actions,
      editMethod: method,
      style,
      clusters,
      primarySide,
      removalBoxes,
      extraStampBoxes,
      movedStampBox,
      removedCluster: hasRemoval && removedCluster && removeSecond ? removedCluster : undefined,
      stampLabel: keptCluster?.locationText ?? stampLabel,
      keepOriginal: keepEffective,
    };
    const outCanvas = renderPlanToCanvas(bitmap, width, height, plan);
    const outBlob = await canvasToBlob(outCanvas, 0.96);
    let jpegBytes: Uint8Array = new Uint8Array(await outBlob.arrayBuffer());
    // EXIF: mutate only tags for fields with action update.
    const changed: FieldMap = {};
    for (const f of updated) {
      if (finalMap[f] != null && String(finalMap[f]).trim() !== '') changed[f] = finalMap[f];
    }
    try {
      const exifRes = mutateExif(jpegBytes, changed);
      jpegBytes = exifRes.bytes;
      exifUpdatedTags = exifRes.updatedTags;
    } catch (err) {
      log('warn', `EXIF update kept original tags for ${path}: ${String(err)}`);
    }
    outputBytes = jpegBytes;
    byteIdentical = false;
    status = 'processed';
    afterUrl = URL.createObjectURL(blobFromBytes(outputBytes, 'image/jpeg'));
    log('ok', `Edited ${path}: ${updated.join(', ') || (hasRemoval ? 'removed watermark' : 'stamp redrawn')}`);
  } else {
    log('info', `Untouched ${path} (byte-identical)`);
  }

  const outputPath = byteIdentical ? path : proposeOutputPath(path);
  const diff: Record<Field, DiffState> = {} as Record<Field, DiffState>;
  for (const f of FIELDS) diff[f] = diffState(actions[f]);

  const ocrEngine: PhotoRecord['ocrEngine'] = aiUsed && !clusters.some((c) => c.words?.length)
    ? 'ai'
    : ocr.engine === 'local' || clusters.some((c) => c.engine === 'local')
      ? 'local'
      : clusters.some((c) => c.engine === 'heuristic')
        ? 'heuristic'
        : 'none';

  try {
    bitmap.close();
  } catch {
    // ignore
  }
  void canvas;
  void clustersForExtras;
  void excelChanged;

  const record: PhotoRecord = {
    id: path,
    originalPath: path,
    filename,
    outputPath,
    recordId: row?.recordId,
    block: row?.block ?? opts.block,
    site: row?.site ?? opts.site,
    activity: row?.activity ?? opts.activity,
    excelRowIndex: row?.rowIndex,
    matchType: match.type,
    matchScore: match.score,
    matched: !!row,
    notes: row?.notes,
    width,
    height,
    originalBytes: originalRef,
    outputBytes,
    beforeUrl,
    afterUrl,
    before,
    exifBefore,
    excel: excelFields,
    final: finalMap,
    actions,
    diff,
    clusters,
    primarySide,
    hasDouble,
    boxes,
    duplicateBox: hasRemoval,
    flags,
    phoneStorage: phoneBase.flagged,
    phoneReasons: phoneBase.reasons,
    keepOriginalOverride: override?.keepOriginalOverride,
    doubleRule: rule,
    editMethod: method,
    style,
    stampLabel,
    status,
    error,
    byteIdentical,
    updatedFields: updated,
    unchangedFields: unchanged,
    exifUpdatedTags,
    ocrEngine,
    ocrExact: Array.from(new Set(clusters.map((c) => c.exact === true))).some(Boolean) && localExact,
    aiUsed,
    ocrRawText: ocr.rawText,
    originalMetadataPreserved: true,
  };
  return record;
}

// ---------------------------------------------------------------------------
// Editor preview + export
// ---------------------------------------------------------------------------

export interface EditorState {
  editMethod: EditMethod;
  style: StyleOptions;
  doubleRule: DoubleRule;
  removeSecond: boolean;
  keepOriginal: boolean;
  boxes: EditBox[];
  fields: FieldMap;
  label: string;
}

export function editorActionsFor(record: PhotoRecord, state: EditorState): FieldActions {
  const out = { ...record.actions };
  for (const f of FIELDS) {
    const desired = (state.fields[f] ?? '').trim();
    if (!desired) {
      if (out[f] === 'update') out[f] = 'missing-in-excel';
      continue;
    }
    if (norm(desired) !== norm(record.before[f] ?? '')) out[f] = 'update';
    else if (out[f] === 'update') out[f] = 'matched-unchanged';
  }
  return out;
}

export async function renderEditorBlob(
  record: PhotoRecord,
  state: EditorState,
): Promise<{ blob: Blob; blobUrl: string; exifTags: string[] }> {
  const originalBytes = record.originalBytes;
  const blob = blobFromBytes(originalBytes, 'image/jpeg');
  const bitmap = await createImageBitmap(blob);
  const width = bitmap.width;
  const height = bitmap.height;
  const actions = editorActionsFor(record, state);
  const keep = state.keepOriginal;
  const clusters = record.clusters;
  const primarySide = state.doubleRule === 'remove-left-keep-right' && record.hasDouble
    ? 'right'
    : state.doubleRule === 'keep-left-remove-right' && record.hasDouble
      ? 'left'
      : state.doubleRule === 'edit-left-only' && record.hasDouble
        ? 'left'
        : record.primarySide;
  const kept = clusters.find((c) => c.side === primarySide);
  const tokenBoxes: Partial<Record<Field, Box>> = {};
  if (kept?.words?.length) {
    for (const f of FIELDS) {
      const m = locateValue(kept.words, f);
      if (m) tokenBoxes[f] = inflateTokenBox(m.box, width, height);
    }
  }
  let effectiveActions = { ...actions };
  if (state.editMethod === 'surgical' && !keep) {
    for (const f of FIELDS) {
      if (effectiveActions[f] === 'update' && !tokenBoxes[f]) effectiveActions[f] = 'issue-preserved';
    }
  }
  const finalMap: FieldMap = {};
  for (const f of FIELDS) {
    const v = state.fields[f];
    if (v != null && String(v).trim() !== '') finalMap[f] = String(v);
    else if (record.before[f] != null) finalMap[f] = record.before[f];
  }
  const removeSide = state.doubleRule === 'remove-left-keep-right' ? 'left' : state.doubleRule === 'keep-left-remove-right' ? 'right' : null;
  const removedCluster = record.hasDouble && removeSide && state.removeSecond ? clusters.find((c) => c.side === removeSide) : undefined;
  const linkedId = `stamp-${primarySide}`;
  const linked = state.boxes.find((b) => b.kind === 'new-stamp' && b.id === linkedId);
  const extraStampBoxes = state.boxes.filter((b) => b.kind === 'new-stamp' && b.id !== linkedId);
  const linkedMoved = !!(linked && kept && !boxesEqual(linked.box, kept.box, 0.025));
  const removalBoxes = state.boxes.filter((b) => b.kind === 'remove-wm').map((b) => b.box);
  if (removedCluster) removalBoxes.push(expandRemovalBox(removedCluster.box, width, height));

  const plan: RenderPlan = {
    before: record.before,
    final: finalMap,
    actions: effectiveActions,
    editMethod: state.editMethod,
    style: state.style,
    clusters,
    primarySide,
    removalBoxes,
    extraStampBoxes,
    movedStampBox: linkedMoved ? linked!.box : null,
    removedCluster: removedCluster ?? undefined,
    stampLabel: kept?.locationText ?? state.label,
    keepOriginal: keep,
  };
  const edited = !keep && (removalBoxes.length > 0 || extraStampBoxes.length > 0 || linkedMoved || hasNoUpdates(effectiveActions) === false);
  let outBytes: Uint8Array;
  let exifTags: string[] = [];
  if (!edited) {
    outBytes = originalBytes;
  } else {
    const canvas = renderPlanToCanvas(bitmap, width, height, plan);
    const outBlob = await canvasToBlob(canvas, 0.96);
    outBytes = new Uint8Array(await outBlob.arrayBuffer());
    const changed: FieldMap = {};
    for (const f of updatedFields(effectiveActions)) {
      if (finalMap[f] != null && String(finalMap[f]).trim() !== '') changed[f] = finalMap[f];
    }
    try {
      const res = mutateExif(outBytes, changed);
      outBytes = res.bytes;
      exifTags = res.updatedTags;
    } catch {
      // keep canvas bytes if EXIF dump fails in preview
    }
  }
  bitmap.close();
  const outBlob = blobFromBytes(outBytes, 'image/jpeg');
  return { blob: outBlob, blobUrl: URL.createObjectURL(outBlob), exifTags };
}

export async function exportBatchZip(zipBytes: Uint8Array, records: PhotoRecord[]): Promise<Uint8Array> {
  const edits = records
    .filter((r) => !r.byteIdentical && r.status === 'processed' && r.outputPath !== r.originalPath)
    .map((r) => ({ path: r.outputPath, bytes: r.outputBytes }));
  // Always attach the three-sheet flags report at the archive root.
  edits.push({ path: 'flags-report.xlsx', bytes: buildFlagsReport(records) });
  return cloneZipWithEdits(zipBytes, edits);
}

/** Run AI OCR on one record (editor inspector button). Sends only the bottom 45% band. */
export async function runAiOcrOnRecord(record: PhotoRecord): Promise<WatermarkCluster[]> {
  const blob = blobFromBytes(record.originalBytes, 'image/jpeg');
  const bitmap = await createImageBitmap(blob);
  try {
    return await callAiOcrSingle(bitmap, bitmap.width, bitmap.height);
  } finally {
    try {
      bitmap.close();
    } catch {
      // ignore
    }
  }
}

export function buildReportBytes(records: PhotoRecord[]): Uint8Array {
  return buildFlagsReport(records);
}

export function blobFromBytes(bytes: Uint8Array, type: string): Blob {
  // Copy into a fresh ArrayBuffer-backed view so Uint8Array<ArrayBufferLike> is a valid BlobPart.
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Blob([copy], { type });
}

export function downloadBytes(bytes: Uint8Array, filename: string, mime = 'application/octet-stream'): void {
  const blob = blobFromBytes(bytes, mime);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export { sampleBoxColors };
