// Match photos to Excel records: exact filename, stem, output name, record_id, fuzzy, Block+Site+Activity.
import type { ExcelRecord } from './xlsxParse';

export type MatchType =
  | 'filename'
  | 'stem'
  | 'output-name'
  | 'record-id'
  | 'fuzzy-filename'
  | 'block-site-activity'
  | 'none';

export interface PhotoKey {
  filename: string;
  stem?: string;
  outputName?: string;
  block?: string;
  site?: string;
  activity?: string;
  recordIdHint?: string;
}

export interface MatchResult {
  record: ExcelRecord | null;
  type: MatchType;
  score: number;
  candidates: number;
  reason?: string;
}

export function baseName(path: string): string {
  const p = String(path ?? '').replace(/\\/g, '/');
  const i = p.lastIndexOf('/');
  return i >= 0 ? p.slice(i + 1) : p;
}

export function extOf(filename: string): string {
  const b = baseName(filename);
  const i = b.lastIndexOf('.');
  return i > 0 ? b.slice(i) : '';
}

export function stemOf(filename: string): string {
  const b = baseName(filename);
  const i = b.lastIndexOf('.');
  return i > 0 ? b.slice(0, i) : b;
}

/** Lowercase alphanumeric-only normalization for filenames. */
export function normalizeName(s: string | undefined): string {
  return String(s ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

/** Lowercase with separators collapsed, for looser comparison. */
export function looseName(s: string | undefined): string {
  return String(s ?? '')
    .toLowerCase()
    .replace(/\.[a-z0-9]{2,5}$/i, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Proposed output filename for an original photo. */
export function proposeOutputName(filename: string): string {
  const base = baseName(filename);
  return `${stemOf(base)}_stamped${extOf(base) || '.jpg'}`;
}

/** Output path inside the cloned ZIP (same folder, proposed output name). */
export function proposeOutputPath(path: string): string {
  const p = String(path ?? '').replace(/\\/g, '/');
  const i = p.lastIndexOf('/');
  const dir = i >= 0 ? p.slice(0, i + 1) : '';
  return dir + proposeOutputName(baseName(p));
}

/** Edit distance for fuzzy filename scoring. */
export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = new Array<number>(b.length + 1);
  let cur = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    const tmp = prev;
    prev = cur;
    cur = tmp;
  }
  return prev[b.length];
}

export function similarity(a: string, b: string): number {
  const na = normalizeName(a);
  const nb = normalizeName(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const dist = levenshtein(na, nb);
  return 1 - dist / Math.max(na.length, nb.length);
}

function hasIsolatedToken(haystack: string, needle: string): boolean {
  const n = String(needle ?? '').trim();
  if (!n) return false;
  const escaped = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  try {
    const re = new RegExp(`(?:^|[^A-Za-z0-9])${escaped}(?:$|[^A-Za-z0-9])`, 'i');
    return re.test(haystack);
  } catch {
    return haystack.toLowerCase().includes(n.toLowerCase());
  }
}

function eqCI(a: string | undefined, b: string | undefined): boolean {
  return String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();
}

function keyFrom(input: string | PhotoKey): PhotoKey {
  if (typeof input === 'string') {
    const filename = baseName(input);
    return { filename, stem: stemOf(filename), outputName: proposeOutputName(filename) };
  }
  const filename = baseName(input.filename);
  return {
    ...input,
    filename,
    stem: input.stem ?? stemOf(filename),
    outputName: input.outputName ?? proposeOutputName(filename),
  };
}

interface Candidate {
  record: ExcelRecord;
  score: number;
}

const FUZZY_THRESHOLD = 0.84;
const FUZZY_MARGIN = 0.02;

/**
 * Match one photo against all Excel records using the fixed order.
 * Ambiguous ties resolve to unmatched.
 */
export function matchPhoto(input: string | PhotoKey, records: ExcelRecord[]): MatchResult {
  const photo = keyFrom(input);
  if (!records.length) return { record: null, type: 'none', score: 0, candidates: 0, reason: 'no rows' };
  const fname = baseName(photo.filename);
  const stem = photo.stem ?? stemOf(fname);

  // 1. exact filename (source_filename may include a folder path; compare basenames).
  {
    const cands = records.filter((r) => r.sourceFilename && baseName(r.sourceFilename).toLowerCase() === fname.toLowerCase());
    if (cands.length === 1) return { record: cands[0], type: 'filename', score: 1, candidates: 1 };
    if (cands.length > 1) return { record: null, type: 'none', score: 0, candidates: cands.length, reason: 'ambiguous filename tie' };
  }

  // 2. stem (source_filename stem equals photo stem).
  {
    const cands = records.filter(
      (r) => r.sourceFilename && stemOf(r.sourceFilename).toLowerCase() === stem.toLowerCase(),
    );
    if (cands.length === 1) return { record: cands[0], type: 'stem', score: 0.98, candidates: 1 };
    if (cands.length > 1) return { record: null, type: 'none', score: 0, candidates: cands.length, reason: 'ambiguous stem tie' };
  }

  // 3. proposed output filename.
  {
    const outName = (photo.outputName ?? proposeOutputName(fname)).toLowerCase();
    const outStem = stemOf(outName).toLowerCase();
    const cands = records.filter((r) => {
      if (!r.sourceFilename) return false;
      const rn = baseName(r.sourceFilename).toLowerCase();
      if (rn === outName) return true;
      if (stemOf(rn) === outStem) return true;
      // A row whose source filename is the stem + extension of our proposed output.
      return normalizeName(rn) === normalizeName(outName);
    });
    if (cands.length === 1) return { record: cands[0], type: 'output-name', score: 0.95, candidates: 1 };
    if (cands.length > 1) return { record: null, type: 'none', score: 0, candidates: cands.length, reason: 'ambiguous output-name tie' };
  }

  // 4. isolated record_id inside filename (or explicit hint).
  {
    const cands = records.filter((r) => {
      if (!r.recordId) return false;
      if (photo.recordIdHint && normalizeName(photo.recordIdHint) === normalizeName(r.recordId)) return true;
      const rid = r.recordId.trim();
      if (/^\d+$/.test(rid)) return false; // pure numbers are not isolated ids
      return hasIsolatedToken(fname, rid) || hasIsolatedToken(stem, rid);
    });
    if (cands.length === 1) return { record: cands[0], type: 'record-id', score: 0.9, candidates: 1 };
    if (cands.length > 1) return { record: null, type: 'none', score: 0, candidates: cands.length, reason: 'ambiguous record-id tie' };
  }

  // 5. fuzzy filename similarity against source_filename.
  {
    const scored: Candidate[] = [];
    for (const r of records) {
      if (!r.sourceFilename) continue;
      const s1 = similarity(fname, baseName(r.sourceFilename));
      const s2 = similarity(stem, stemOf(r.sourceFilename));
      const s = Math.max(s1, s2);
      if (s >= FUZZY_THRESHOLD) scored.push({ record: r, score: s });
    }
    if (scored.length) {
      scored.sort((a, b) => b.score - a.score);
      const best = scored[0];
      const tied = scored.filter((c) => c !== best && best.score - c.score < FUZZY_MARGIN);
      // A different record with an equal-or-near score is an ambiguous tie.
      const otherTie = tied.some((c) => c.record.rowIndex !== best.record.rowIndex);
      if (otherTie) {
        return { record: null, type: 'none', score: best.score, candidates: 1 + tied.length, reason: 'ambiguous fuzzy tie' };
      }
      return { record: best.record, type: 'fuzzy-filename', score: best.score, candidates: 1 };
    }
  }

  // 6. unique Block + Site + Activity.
  if (photo.block && photo.site) {
    const cands = records.filter((r) => {
      if (!eqCI(r.block, photo.block) || !eqCI(r.site, photo.site)) return false;
      if (photo.activity && String(photo.activity).trim() !== '') {
        return eqCI(r.activity, photo.activity);
      }
      // Activity optional in the toolbar: match rows with any activity for this block+site.
      return true;
    });
    if (cands.length === 1) return { record: cands[0], type: 'block-site-activity', score: 0.7, candidates: 1 };
    if (cands.length > 1) return { record: null, type: 'none', score: 0, candidates: cands.length, reason: 'ambiguous block/site/activity tie' };
  }

  return { record: null, type: 'none', score: 0, candidates: 0, reason: 'no match' };
}

export interface MatchAllResult {
  matches: { key: PhotoKey; result: MatchResult }[];
  matchedRowIndexes: Set<number>;
  unmatchedRows: ExcelRecord[];
  unmatchedPhotos: PhotoKey[];
}

/** Match a list of photos against records and report unmatched rows. */
export function matchAll(
  photos: (string | PhotoKey)[],
  records: ExcelRecord[],
): MatchAllResult {
  const matches: { key: PhotoKey; result: MatchResult }[] = [];
  const matchedRowIndexes = new Set<number>();
  const unmatchedPhotos: PhotoKey[] = [];
  for (const p of photos) {
    const key = keyFrom(p);
    const result = matchPhoto(key, records);
    matches.push({ key, result });
    if (result.record) {
      if (matchedRowIndexes.has(result.record.rowIndex)) {
        // Two photos matched the same row: second is ambiguous.
        const idx = matches.length - 1;
        matches[idx] = {
          key,
          result: { record: null, type: 'none', score: 0, candidates: 1, reason: 'row already used' },
        };
        unmatchedPhotos.push(key);
      } else {
        matchedRowIndexes.add(result.record.rowIndex);
      }
    } else {
      unmatchedPhotos.push(key);
    }
  }
  const unmatchedRows = records.filter((r) => !matchedRowIndexes.has(r.rowIndex));
  return { matches, matchedRowIndexes, unmatchedRows, unmatchedPhotos };
}

/** Derive match key from an Excel row (for showing row details). */
export function rowLabel(r: ExcelRecord): string {
  const parts: string[] = [];
  if (r.recordId) parts.push(r.recordId);
  if (r.block) parts.push(r.block);
  if (r.site) parts.push(r.site);
  if (r.activity) parts.push(r.activity);
  return parts.join(' / ') || `Row ${r.rowIndex + 1}`;
}
