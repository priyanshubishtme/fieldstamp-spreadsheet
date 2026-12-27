/// <reference lib="webworker" />
// OCR worker: OffscreenCanvas + one reused tesseract worker.
import { createWorker } from 'tesseract.js';
import type { Box, OcrWord, Side, WatermarkCluster } from '../types';
import { cropImage, mapBoxToFullImage, preprocessRegion, resizeToWidth, type RawImage } from '../utils/ocrPreprocess';
import { heuristicDetect } from '../utils/heuristicOcr';
import { extractFieldsFromWords, wordsToLines } from '../utils/tokenLocate';
import { cardFromWords, unionBoxes, padBox } from '../utils/boxExpand';

interface OcrRequest {
  id: number;
  width: number;
  height: number;
  /** RGBA pixels of the full frame (transferred ArrayBuffer). Empty for a warm-up request. */
  pixels: ArrayBuffer;
  /** Warm-up: load tesseract now so the first photo does not wait for it. */
  warm?: boolean;
}

interface OcrResponse {
  id: number;
  clusters: WatermarkCluster[];
  engine: 'local' | 'heuristic';
  exactCount: number;
  error?: string;
}

let tesseractPromise: Promise<any> | null = null;

async function getTesseractWorker(): Promise<any> {
  if (!tesseractPromise) {
    tesseractPromise = (async () => {
      // One worker reused for every photo. TODO: verify createWorker signature for tesseract.js v7.
      const worker: any = await (createWorker as any)('eng', 1, {});
      try {
        await worker.setParameters({
          tessedit_pageseg_mode: '6', // PSM 6: uniform block of text
          preserve_interword_spaces: '1',
        });
      } catch {
        // Some builds accept numeric PSM through recognize options instead.
      }
      return worker;
    })().catch((err) => {
      tesseractPromise = null;
      throw err;
    });
  }
  return tesseractPromise;
}

function extractRawWords(data: any): any[] {
  const out: any[] = [];
  const add = (arr: any) => {
    if (!Array.isArray(arr)) return;
    for (const w of arr) {
      if (w && typeof w.text === 'string' && w.bbox) out.push(w);
    }
  };
  if (Array.isArray(data?.blocks) && data.blocks.length) {
    for (const b of data.blocks) {
      let found = false;
      for (const p of b.paragraphs ?? []) {
        for (const l of p.lines ?? []) {
          if (Array.isArray(l.words) && l.words.length) {
            add(l.words);
            found = true;
          }
        }
      }
      if (!found && Array.isArray(b.lines)) {
        for (const l of b.lines) {
          if (Array.isArray(l.words) && l.words.length) {
            add(l.words);
            found = true;
          }
        }
      }
      if (!found && Array.isArray(b.words)) {
        add(b.words);
        found = true;
      }
    }
  }
  if (out.length === 0) add(data?.words);
  if (out.length === 0 && Array.isArray(data?.lines)) {
    for (const l of data.lines) add(l.words);
  }
  // Basic noise filter.
  return out.filter((w) => {
    const t = String(w.text).trim();
    if (!t || t.length > 80) return false;
    const conf = typeof w.confidence === 'number' ? w.confidence : 80;
    if (conf < 20) return false;
    return /[A-Za-z0-9]/.test(t);
  });
}

async function recognizeHalf(
  full: RawImage,
  side: Side,
  heurBox: Box | null = null,
): Promise<OcrWord[]> {
  const W = full.width;
  const H = full.height;
  const bandTop = Math.floor(H * 0.55);
  const bandH = H - bandTop;
  let cropX = side === 'left' ? 0 : Math.floor(W / 2);
  let cropW = side === 'left' ? Math.floor(W / 2) : W - Math.floor(W / 2);
  let cropY = bandTop;
  let cropH = bandH;
  // Tighten the OCR input to the heuristic ink box (padded) on large photos only, so big
  // phone frames cost far less while small demo frames keep the full half band.
  if (heurBox && cropW >= 1000) {
    const padX = Math.round(W * 0.05);
    const padY = Math.round(H * 0.05);
    const bx0 = Math.max(cropX, Math.floor(heurBox.x * W) - padX);
    const by0 = Math.max(cropY, Math.floor(heurBox.y * H) - padY);
    const bx1 = Math.min(cropX + cropW, Math.ceil((heurBox.x + heurBox.w) * W) + padX);
    const by1 = Math.min(cropY + cropH, Math.ceil((heurBox.y + heurBox.h) * H) + padY);
    const bw = bx1 - bx0;
    const bh = by1 - by0;
    if (bw >= 120 && bh >= 80 && bw * bh < cropW * cropH * 0.8) {
      cropX = bx0;
      cropY = by0;
      cropW = bw;
      cropH = bh;
    }
  }
  const rawRegion = cropImage(full, { x: cropX, y: cropY, w: cropW, h: cropH });
  // Turbo: grayscale/invert/stretch on the source crop first, then ONE bilinear resize to the
  // OCR width (same 1280px final target as before, without the old upscale-then-downscale pass).
  const MAX_OCR_WIDTH = 1280;
  const pre = preprocessRegion(rawRegion, { skipUpscale: true });
  const targetW = rawRegion.width >= MAX_OCR_WIDTH ? MAX_OCR_WIDTH : Math.min(MAX_OCR_WIDTH, rawRegion.width * 2);
  const preImg = resizeToWidth(pre.image, targetW);
  const totalScale = rawRegion.width > 0 ? preImg.width / rawRegion.width : 1;

  if (typeof OffscreenCanvas === 'undefined') return [];
  const canvas = new OffscreenCanvas(preImg.width, preImg.height);
  const ctx = canvas.getContext('2d');
  if (!ctx) return [];
  const imageData = new ImageData(new Uint8ClampedArray(preImg.data), preImg.width, preImg.height);
  ctx.putImageData(imageData, 0, 0);

  const worker = await getTesseractWorker();
  let data: any;
  try {
    // TODO: verify recognize output config for blocks:true in tesseract.js v7.
    const result: any = await worker.recognize(
      canvas,
      { tessedit_pageseg_mode: '6' },
      { blocks: true, text: true, words: true },
    );
    data = result?.data ?? result;
  } catch {
    try {
      const result: any = await worker.recognize(canvas);
      data = result?.data ?? result;
    } catch {
      return [];
    }
  }
  const raw = extractRawWords(data);
  const words: OcrWord[] = [];
  for (const w of raw) {
    const b = w.bbox ?? {};
    const x0 = Number(b.x0 ?? b.left ?? 0);
    const y0 = Number(b.y0 ?? b.top ?? 0);
    const x1 = Number(b.x1 ?? x0 + Number(b.width ?? 0));
    const y1 = Number(b.y1 ?? y0 + Number(b.height ?? 0));
    if (!(x1 > x0) || !(y1 > y0)) continue;
    const box = mapBoxToFullImage(
      { x0, y0, x1, y1 },
      { x: cropX, y: cropY, w: cropW, h: cropH },
      W,
      H,
      totalScale,
    );
    const text = String(w.text).trim();
    if (!text) continue;
    words.push({
      text,
      box,
      conf: Math.max(0, Math.min(1, (typeof w.confidence === 'number' ? w.confidence : 75) / 100)),
    });
  }
  // Sort reading order (top-to-bottom, left-to-right).
  words.sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);
  return words;
}

function buildClusters(full: RawImage): { clusters: WatermarkCluster[]; exactCount: number; engine: 'local' | 'heuristic' } {
  const clusters: WatermarkCluster[] = [];
  let anyLocal = false;
  let exactCount = 0;
  // Heuristic runs regardless as a geometry fallback for sides without text.
  let heuristic: WatermarkCluster[] = [];
  try {
    heuristic = heuristicDetect(full);
  } catch {
    heuristic = [];
  }
  return { clusters, exactCount, engine: anyLocal ? 'local' : 'heuristic' };
}

async function handleRequest(req: OcrRequest): Promise<OcrResponse> {
  if (req.warm) {
    // Load tesseract and the language data once; the response only signals readiness.
    await getTesseractWorker();
    return { id: req.id, clusters: [], engine: 'local', exactCount: 0 };
  }
  const full: RawImage = {
    width: req.width,
    height: req.height,
    data: new Uint8ClampedArray(req.pixels),
  };
  const clusters: WatermarkCluster[] = [];
  let anyLocal = false;
  let exactCount = 0;
  let error: string | undefined;

  let heuristic: WatermarkCluster[] = [];
  try {
    heuristic = heuristicDetect(full);
  } catch (err) {
    error = String(err);
  }

  for (const side of ['left', 'right'] as Side[]) {
    const heur = heuristic.find((h) => h.side === side);
    let words: OcrWord[] = [];
    try {
      words = await recognizeHalf(full, side, heur?.box ?? null);
    } catch (err) {
      error = String(err);
      words = [];
    }
    if (words.length > 0) {
      const extracted = extractFieldsFromWords(words);
      const hasFields = Object.values(extracted.fields).some((v) => v != null && String(v).trim() !== '');
      if (!hasFields) {
        // OCR produced tokens but no recognizable watermark field: treat as background noise.
        if (heur) clusters.push(heur);
        continue;
      }
      anyLocal = true;
      const card = cardFromWords(words, side);
      const fallback = { x: side === 'left' ? 0 : 0.5, y: 0.55, w: 0.5, h: 0.45 };
      // Union OCR word bounds with the pixel-heuristic ink bounds so lines the OCR missed
      // (e.g. a faint Note line) are still inside the card box for full redraw / removal.
      const baseBox = card?.box ?? heur?.box ?? fallback;
      const merged = heur ? unionBoxes([baseBox, heur.box]) : baseBox;
      const padded = padBox(merged, 0.008, 0.008);
      if (extracted.exact) exactCount++;
      clusters.push({
        side,
        box: padded,
        fields: extracted.fields,
        rawText: wordsToLines(words).join('\n'),
        lines: wordsToLines(words),
        words,
        engine: 'local',
        exact: extracted.exact,
        backgroundStyle: heur?.backgroundStyle ?? 'semi-transparent',
        textColor: heur?.textColor,
      });
    } else if (heur) {
      clusters.push(heur);
    }
  }

  // If OCR found nothing at all, heuristic clusters are the result.
  clusters.sort((a, b) => (a.side === b.side ? 0 : a.side === 'left' ? -1 : 1));
  return {
    id: req.id,
    clusters,
    engine: anyLocal ? 'local' : 'heuristic',
    exactCount,
    error,
  };
}

self.onmessage = async (ev: MessageEvent<OcrRequest>) => {
  const req = ev.data;
  try {
    const res = await handleRequest(req);
    (self as unknown as Worker).postMessage(res);
  } catch (err) {
    const res: OcrResponse = {
      id: req.id,
      clusters: [],
      engine: 'heuristic',
      exactCount: 0,
      error: String(err),
    };
    (self as unknown as Worker).postMessage(res);
  }
};

export { buildClusters };
