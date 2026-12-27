// Expand a tight value box to the watermark card boundary using OCR words on the same side.
import type { Box, OcrWord, Side } from '../types';

export interface ExpandOptions {
  /** Extra padding around the card, normalized. Default 0.012. */
  padding?: number;
  /** Clamp the card to its half of the frame (left: x+w <= 0.5). Default true. */
  clampToHalf?: boolean;
}

export function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

export function clampBox(box: Box): Box {
  const x1 = clamp01(box.x);
  const y1 = clamp01(box.y);
  const x2 = clamp01(box.x + box.w);
  const y2 = clamp01(box.y + box.h);
  return { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) };
}

export function padBox(box: Box, padX: number, padY = padX): Box {
  return clampBox({
    x: box.x - padX,
    y: box.y - padY,
    w: box.w + padX * 2,
    h: box.h + padY * 2,
  });
}

export function unionBoxes(boxes: Box[]): Box {
  if (boxes.length === 0) return { x: 0, y: 0, w: 0, h: 0 };
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  for (const b of boxes) {
    x1 = Math.min(x1, b.x);
    y1 = Math.min(y1, b.y);
    x2 = Math.max(x2, b.x + b.w);
    y2 = Math.max(y2, b.y + b.h);
  }
  return clampBox({ x: x1, y: y1, w: x2 - x1, h: y2 - y1 });
}

export function boxCenter(b: Box): { x: number; y: number } {
  return { x: b.x + b.w / 2, y: b.y + b.h / 2 };
}

export function sideOfBox(b: Box): Side {
  return boxCenter(b).x < 0.5 ? 'left' : 'right';
}

export function sideOfWord(w: OcrWord): Side {
  return boxCenter(w.box).x < 0.5 ? 'left' : 'right';
}

export function median(nums: number[]): number {
  if (nums.length === 0) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export interface WordCard {
  box: Box;
  words: OcrWord[];
}

/**
 * Group same-side words into card regions by line gaps.
 * Used to find the primary card for a side when no value box is provided.
 */
export function cardFromWords(words: OcrWord[], side: Side): WordCard | null {
  const sideWords = words.filter((w) => sideOfWord(w) === side);
  if (sideWords.length === 0) return null;
  const heights = sideWords.map((w) => w.box.h);
  const lineH = Math.max(0.012, median(heights));
  const gap = lineH * 1.8;

  // Connected components by vertical gap (sorted by y).
  const sorted = [...sideWords].sort((a, b) => a.box.y - b.box.y);
  const groups: OcrWord[][] = [];
  for (const w of sorted) {
    let joined = false;
    for (const g of groups) {
      const gb = unionBoxes(g.map((x) => x.box));
      const vGap = Math.max(0, Math.max(gb.y - (w.box.y + w.box.h), w.box.y - (gb.y + gb.h)));
      if (vGap <= gap) {
        g.push(w);
        joined = true;
        break;
      }
    }
    if (!joined) groups.push([w]);
  }
  // Largest group (most words / area) is the primary card.
  groups.sort((a, b) => {
    const ab = unionBoxes(a.map((x) => x.box));
    const bb = unionBoxes(b.map((x) => x.box));
    return b.length - a.length || bb.w * bb.h - ab.w * ab.h;
  });
  const best = groups[0];
  return { box: unionBoxes(best.map((w) => w.box)), words: best };
}

/**
 * Expand a tight value box to the card boundary that holds it.
 * Words on the same side that sit on the same card (within line-gap reach) are unioned in.
 */
export function expandToCard(
  valueBox: Box,
  words: OcrWord[],
  side?: Side,
  opts: ExpandOptions = {},
): Box {
  const padding = opts.padding ?? 0.012;
  const clampToHalf = opts.clampToHalf ?? true;
  const resolvedSide = side ?? sideOfBox(valueBox);
  const sameSide = words.filter((w) => sideOfWord(w) === resolvedSide);

  if (sameSide.length === 0) {
    return finalize(padBox(valueBox, padding * 1.6), resolvedSide, clampToHalf);
  }

  const heights = sameSide.map((w) => w.box.h).filter((h) => h > 0);
  const lineH = Math.max(0.012, median(heights));
  const reach = lineH * 1.5;

  let card: Box = { ...valueBox };
  const included = new Set<OcrWord>();
  // Words that overlap the value box vertically belong to it immediately.
  for (const w of sameSide) {
    const vOverlap = Math.min(card.y + card.h, w.box.y + w.box.h) - Math.max(card.y, w.box.y);
    if (vOverlap > 0) included.add(w);
  }
  // Grow until no new word is within reach of the card's vertical extent.
  let changed = true;
  let guard = 0;
  while (changed && guard++ < 64) {
    changed = false;
    const boxes: Box[] = [valueBox];
    for (const w of included) boxes.push(w.box);
    card = unionBoxes(boxes);
    for (const w of sameSide) {
      if (included.has(w)) continue;
      const vGap = Math.max(0, Math.max(card.y - (w.box.y + w.box.h), w.box.y - (card.y + card.h)));
      // Restrict horizontal reach to the same half-card neighborhood: center distance <= 0.5.
      if (vGap <= reach) {
        included.add(w);
        changed = true;
      }
    }
  }
  const boxes: Box[] = [valueBox];
  for (const w of included) boxes.push(w.box);
  card = unionBoxes(boxes);

  // Card border/padding: a bit wider horizontally so the card edge is covered.
  const padX = Math.max(padding, lineH * 0.45);
  const padY = Math.max(padding, lineH * 0.3);
  return finalize(padBox(card, padX, padY), resolvedSide, clampToHalf);
}

function finalize(box: Box, side: Side, clampToHalf: boolean): Box {
  let b = clampBox(box);
  if (clampToHalf) {
    if (side === 'left' && b.x + b.w > 0.5) b = { ...b, w: Math.max(0.001, 0.5 - b.x) };
    if (side === 'right' && b.x < 0.5) b = { ...b, x: 0.5, w: Math.max(0.001, b.x + b.w - 0.5) };
  }
  return b;
}

/** True if two boxes overlap at all. */
export function boxesOverlap(a: Box, b: Box): boolean {
  return (
    a.x < b.x + b.w &&
    a.x + a.w > b.x &&
    a.y < b.y + b.h &&
    a.y + a.h > b.y
  );
}

/** Normalize a box drawn in either direction (negative w/h) and clamp it. */
export function normalizeBox(box: Box): Box {
  const x1 = clamp01(Math.min(box.x, box.x + box.w));
  const y1 = clamp01(Math.min(box.y, box.y + box.h));
  const x2 = clamp01(Math.max(box.x, box.x + box.w));
  const y2 = clamp01(Math.max(box.y, box.y + box.h));
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}
