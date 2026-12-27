// Value-token locator. Finds the tight value box for a field, excludes labels and trailing units.
import type { Box, Field, FieldMap, OcrWord } from '../types';

export interface ValueMatch {
  box: Box;
  text: string;
  wordIndexes: number[];
  confidence: number;
  labeled: boolean;
}

interface LineToken {
  text: string;
  box: Box;
  conf: number;
  wordIndex: number;
}

const LABEL_PATTERNS: Record<Field, RegExp> = {
  date: /^(?:date|dt|dated|tanggal|dt\.?)\s*[:\-]?$/i,
  time: /^(?:time|waktu|jam|tm\.?)\s*[:\-]?$/i,
  latitude: /^(?:lat(?:itude)?|gps\s*lat|lintang)\s*[:\-]?$/i,
  longitude: /^(?:lon(?:g(?:itude)?)?|lng|bujur)\s*[:\-]?$/i,
  accuracy: /^(?:acc(?:uracy)?|akurasi|gps\s*acc)\s*[:\-]?[±]?$/i,
  elevation: /^(?:elev(?:ation)?|alt(?:itude)?|ketinggian)\s*[:\-]?$/i,
  note: /^(?:note|notes|catatan|ket\.?|keterangan)\s*[:\-]?$/i,
};

// Inline "Label: value" inside one token or across tokens. We operate on joined line text.
const INLINE_LABEL: Record<Field, RegExp> = {
  date: /\b(?:date|dated|tanggal)\s*[:\-]\s*/i,
  time: /\b(?:time|waktu|jam)\s*[:\-]\s*/i,
  latitude: /\b(?:lat(?:itude)?|lintang|gps\s*lat)\s*[:\-]\s*/i,
  longitude: /\b(?:lon(?:g(?:itude)?)?|lng|bujur)\s*[:\-]\s*/i,
  accuracy: /\b(?:acc(?:uracy)?|akurasi|gps\s*acc)\s*[:\-]?\s*±?\s*/i,
  elevation: /\b(?:elev(?:ation)?|alt(?:itude)?|ketinggian)\s*[:\-]\s*/i,
  note: /\b(?:note|notes|catatan|keterangan)\s*[:\-]\s*/i,
};

// Patterns capture the VALUE only. Trailing units (m, km, ft, °) are outside the captured group.
const VALUE_PATTERNS: Record<Field, RegExp> = {
  date: /(\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}|\d{1,2}\s+[A-Za-z]{3,9}\.?\s+\d{4}|[A-Za-z]{3,9}\.?\s+\d{1,2},?\s+\d{4})/,
  time: /(\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AaPp][Mm])?)/,
  latitude: /([+-]?\d{1,3}(?:[.,]\d+)?\s*°(?:\s*\d{1,2}(?:[.,]\d+)?\s*['′])?(?:\s*\d{1,2}(?:[.,]\d+)?\s*["″])?\s*[NS])|([+-]?\d{1,3}\.\d+\s*[NS]?)|([+-]?\d{1,3}\.\d+)/,
  longitude: /([+-]?\d{1,3}(?:[.,]\d+)?\s*°(?:\s*\d{1,2}(?:[.,]\d+)?\s*['′])?(?:\s*\d{1,2}(?:[.,]\d+)?\s*["″])?\s*[EW])|([+-]?\d{1,3}\.\d+\s*[EW]?)|([+-]?\d{1,3}\.\d+)/,
  accuracy: /([±+-]?\d+(?:\.\d+)?)/,
  elevation: /([+-]?\d+(?:\.\d+)?)/,
  note: /(.+?)(?=\s*(?:\b(?:acc|elev|alt|lat|long?|date|time)\s*[:\-])|$)/i,
};

/** Group words into visual lines by vertical center proximity. */
export function groupWordLines(words: OcrWord[]): OcrWord[][] {
  if (words.length === 0) return [];
  const sorted = [...words].sort((a, b) => a.box.y + a.box.h / 2 - (b.box.y + b.box.h / 2));
  const lines: OcrWord[][] = [];
  for (const w of sorted) {
    const cy = w.box.y + w.box.h / 2;
    let placed = false;
    for (const line of lines) {
      const ref = line[0];
      const rcy = ref.box.y + ref.box.h / 2;
      const tol = Math.max(ref.box.h, w.box.h) * 0.65;
      if (Math.abs(cy - rcy) <= tol) {
        line.push(w);
        placed = true;
        break;
      }
    }
    if (!placed) lines.push([w]);
  }
  for (const line of lines) line.sort((a, b) => a.box.x - b.box.x);
  lines.sort((a, b) => a[0].box.y - b[0].box.y);
  return lines;
}

export function unionBox(boxes: Box[]): Box {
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
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

function subWordBox(word: OcrWord, startChar: number, endChar: number): Box {
  const len = Math.max(1, word.text.length);
  const x1 = word.box.x + (word.box.w * startChar) / len;
  const x2 = word.box.x + (word.box.w * endChar) / len;
  return { x: x1, y: word.box.y, w: Math.max(0.0001, x2 - x1), h: word.box.h };
}

interface LineBuild {
  text: string;
  tokens: { word: OcrWord; wordIndex: number; start: number; end: number }[];
}

function buildLineText(lineWords: (OcrWord & { _idx: number })[]): LineBuild {
  let text = '';
  const tokens: LineBuild['tokens'] = [];
  for (const w of lineWords) {
    if (text.length > 0) text += ' ';
    const start = text.length;
    text += w.text;
    tokens.push({ word: w, wordIndex: w._idx, start, end: text.length });
  }
  return { text, tokens };
}

function boxForCharRange(line: LineBuild, start: number, end: number): { box: Box; wordIndexes: number[] } | null {
  const boxes: Box[] = [];
  const idxs: number[] = [];
  for (const t of line.tokens) {
    const s = Math.max(start, t.start);
    const e = Math.min(end, t.end);
    if (e <= s) continue;
    const localS = s - t.start;
    const localE = e - t.start;
    if (localS === 0 && localE === t.word.text.length) boxes.push(t.word.box);
    else boxes.push(subWordBox(t.word, localS, localE));
    if (!idxs.includes(t.wordIndex)) idxs.push(t.wordIndex);
  }
  if (boxes.length === 0) return null;
  return { box: unionBox(boxes), wordIndexes: idxs };
}

function trimRange(text: string, start: number, end: number): [number, number] {
  let s = start;
  let e = end;
  while (s < e && /\s/.test(text[s])) s++;
  while (e > s && /\s|[.,;]$/.test(text[e - 1])) e--;
  // Strip trailing units from captured ranges (defence in depth; patterns exclude them).
  const tail = text.slice(s, e);
  const unit = tail.match(/\s+(?:m|km|ft|mi|meters?|metres?)$/i);
  if (unit) e -= unit[0].length;
  const deg = tail.match(/[°º]$/);
  if (deg && !/[NSWE]\s*$/i.test(tail)) e -= 1;
  return [s, e];
}

function isLabelText(text: string): boolean {
  return /^(?:acc(?:uracy)?|lat(?:itude)?|lon(?:g(?:itude)?)?|lng|elev(?:ation)?|alt(?:itude)?|note|notes|gps|date|time|location|loc)\s*[:\-]?$/i.test(
    text.trim(),
  );
}

/** Locate the value for one field in one cluster's words. */
export function locateValue(words: OcrWord[], field: Field): ValueMatch | null {
  if (words.length === 0) return null;
  const indexed = words.map((w, i) => ({ ...w, _idx: i })) as (OcrWord & { _idx: number })[];
  const lines = groupWordLines(indexed) as (OcrWord & { _idx: number })[][];
  const valueRe = new RegExp(VALUE_PATTERNS[field].source, 'i');
  const inlineRe = new RegExp(INLINE_LABEL[field].source, 'i');

  // Pass 1: labeled matches. Pass 2: unlabeled strong patterns (not for accuracy/elevation/note unless symbol present).
  for (let pass = 0; pass < 2; pass++) {
    if (pass === 1) {
      if (field === 'accuracy' || field === 'elevation' || field === 'note') continue;
    }
    for (const lineWords of lines) {
      const line = buildLineText(lineWords);
      let searchFrom = 0;
      let labeled = false;
      let labelEnd = -1;
      {
        const lm = inlineRe.exec(line.text);
        if (lm) {
          labelEnd = lm.index + lm[0].length;
          searchFrom = labelEnd;
          labeled = true;
        } else {
          // Label as its own token: "ACC:" / "Lat" etc. Skip it, search after it.
          for (const t of line.tokens) {
            if (LABEL_PATTERNS[field].test(t.word.text.trim()) || (field === 'accuracy' && /^acc[:\-]?$/i.test(t.word.text.trim()))) {
              labelEnd = t.end;
              searchFrom = t.end;
              labeled = true;
              break;
            }
          }
        }
      }
      if (pass === 0 && !labeled) continue;
      if (pass === 1) labeled = false;

      // For accuracy, accept a leading ± even without a label in pass 2? handled in pass 1 via label.
      const scope = labeled ? line.text.slice(searchFrom) : line.text.slice(pass === 1 ? 0 : searchFrom);
      const m = pass === 1 ? findUnlabeledValue(scope, field) : valueRe.exec(scope);
      if (!m) continue;
      const start = (labeled ? searchFrom : 0) + m.index;
      const end = start + m[0].length;
      const [ts, te] = trimRange(line.text, start, end);
      if (te <= ts) continue;
      // Must cover at least one digit/letter.
      const matchedText = line.text.slice(ts, te);
      if (!/[A-Za-z0-9]/.test(matchedText)) continue;
      // Guard: never return a label-only token as a value.
      if (isLabelText(matchedText)) continue;
      const range = boxForCharRange(line, ts, te);
      if (!range) continue;
      const conf = lineWords
        .filter((w) => range.wordIndexes.includes(w._idx))
        .reduce((a, w) => a + (w.conf ?? 0.8), 0) / Math.max(1, range.wordIndexes.length);
      return { box: range.box, text: matchedText, wordIndexes: range.wordIndexes, confidence: conf, labeled };
    }
  }
  return null;
}

function findUnlabeledValue(scope: string, field: Field): RegExpExecArray | null {
  if (field === 'latitude') {
    // Strong latitude: has N/S suffix or degree mark or >= 3 decimals.
    const re = /([+-]?\d{1,3}(?:\.\d{2,})\s*[NS]|[+-]?\d{1,3}\s*°(?:\s*\d{1,2}(?:[.,]\d+)?\s*['′])?(?:\s*\d{1,2}(?:[.,]\d+)?\s*["″])?\s*[NS]?)/;
    return re.exec(scope);
  }
  if (field === 'longitude') {
    const re = /([+-]?\d{1,3}(?:\.\d{2,})\s*[EW]|[+-]?\d{1,3}\s*°(?:\s*\d{1,2}(?:[.,]\d+)?\s*['′])?(?:\s*\d{1,2}(?:[.,]\d+)?\s*["″])?\s*[EW]?)/;
    return re.exec(scope);
  }
  return new RegExp(VALUE_PATTERNS[field].source, 'i').exec(scope);
}

/**
 * Locate value boxes for all fields present in a cluster's words.
 */
export function locateAllValues(
  words: OcrWord[],
  fields: Field[],
): Partial<Record<Field, Box>> {
  const out: Partial<Record<Field, Box>> = {};
  for (const f of fields) {
    const m = locateValue(words, f);
    if (m) out[f] = m.box;
  }
  return out;
}

/** Extract readable field values from OCR words. */
export function extractFieldsFromWords(words: OcrWord[]): {
  fields: FieldMap;
  exact: boolean;
  missing: Field[];
  confidence: Partial<Record<Field, number>>;
} {
  const all: Field[] = ['date', 'time', 'latitude', 'longitude', 'accuracy', 'elevation', 'note'];
  const fields: FieldMap = {};
  const confidence: Partial<Record<Field, number>> = {};
  const missing: Field[] = [];
  for (const f of all) {
    const m = locateValue(words, f);
    if (!m) {
      missing.push(f);
      continue;
    }
    fields[f] = m.text;
    confidence[f] = m.confidence;
  }
  const exact =
    missing.length === 0 &&
    all.every((f) => (confidence[f] ?? 0) >= 0.55) &&
    (() => {
      // Every field must be labeled to call it exact.
      return all.every((f) => {
        const m = locateValue(words, f);
        return !!m && m.labeled;
      });
    })();
  return { fields, exact, missing, confidence };
}

/** Raw text of a cluster's words, line by line. */
export function wordsToLines(words: OcrWord[]): string[] {
  return groupWordLines(words).map((line) =>
    line
      .map((w) => w.text)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim(),
  ).filter(Boolean);
}
