// Excel/CSV parsing: header aliasing, SheetJS .w display text, serial + fractional time coercion.
import * as XLSX from 'xlsx';
import type { FieldMap } from '../types';
import {
  excelSerialToUtcDate,
  formatDisplayDate,
  formatDisplayTime,
  parseDateParts,
  parseTimeParts,
} from './exifMutate';

export type CanonicalColumn =
  | 'record_id'
  | 'block_name'
  | 'site_name'
  | 'activity'
  | 'source_filename'
  | 'new_date'
  | 'new_time'
  | 'latitude'
  | 'longitude'
  | 'accuracy'
  | 'elevation'
  | 'watermark_note'
  | 'keep_original'
  | 'notes';

export const HEADER_ALIASES: Record<CanonicalColumn, string[]> = {
  record_id: ['record_id', 'recordid', 'record id', 'rec_id', 'rec id', 'id', 'record', 'record_no', 'record_number'],
  block_name: ['block_name', 'block name', 'block', 'blk', 'block_id'],
  site_name: ['site_name', 'site name', 'site', 'site_id', 'site_no'],
  activity: ['activity', 'activity_name', 'activity name', 'act', 'activity_id'],
  source_filename: ['source_filename', 'source filename', 'filename', 'file_name', 'file name', 'file', 'photo', 'photo_name', 'photo name', 'original_filename', 'original filename', 'image'],
  new_date: ['new_date', 'new date', 'date', 'corrected_date', 'corrected date', 'stamp_date', 'watermark_date'],
  new_time: ['new_time', 'new time', 'time', 'corrected_time', 'corrected time', 'stamp_time', 'watermark_time'],
  latitude: ['latitude', 'lat', 'gps_lat', 'gps lat', 'gps_latitude'],
  longitude: ['longitude', 'lng', 'lon', 'long', 'gps_lng', 'gps_lon', 'gps_longitude'],
  accuracy: ['acc', 'accuracy', 'gps_acc', 'gps acc', 'gps_accuracy', 'acc_m', 'acc (m)', 'accuracy (m)', 'positional_accuracy'],
  elevation: ['elevation', 'elev', 'altitude', 'alt', 'elev_m', 'elev (m)', 'altitude (m)', 'elevation (m)'],
  watermark_note: ['watermark_note', 'watermark note', 'stamp_note', 'stamp note', 'note', 'watermark', 'caption'],
  keep_original: ['keep_original', 'keep original', 'keep', 'phone_storage', 'phone storage', 'keep_phone', 'do_not_edit'],
  notes: ['notes', 'remarks', 'remark', 'comments', 'comment', 'description'],
};

export interface CellLike {
  /** SheetJS formatted display text (.w). */
  w?: string;
  /** Raw value. */
  v?: unknown;
  /** Cell type: n, s, d, b, e, z. */
  t?: string;
  /** Number format. */
  z?: string;
}

export interface ExcelRecord {
  rowIndex: number;
  recordId?: string;
  block?: string;
  site?: string;
  activity?: string;
  sourceFilename?: string;
  keepOriginal: boolean;
  notes?: string;
  fields: FieldMap;
  raw: Record<string, string>;
  /** All raw display strings by canonical column. */
  display: Partial<Record<CanonicalColumn, string>>;
}

export interface ParsedWorkbook {
  rows: ExcelRecord[];
  headers: string[];
  columnMap: Partial<Record<CanonicalColumn, number>>;
  sheetName: string;
  warnings: string[];
}

/** Normalize a header cell: lowercase, trim, punctuation to underscore. */
export function normalizeHeader(h: string): string {
  return String(h ?? '')
    .replace(/^\uFEFF/, '')
    .toLowerCase()
    .replace(/[°±]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/** Map header names to canonical columns using alias lists. */
export function detectColumns(headerRow: string[]): Partial<Record<CanonicalColumn, number>> {
  const map: Partial<Record<CanonicalColumn, number>> = {};
  const normHeaders = headerRow.map((h) => normalizeHeader(h));
  const used = new Set<number>();
  // First pass: exact alias match. Prefer canonical name equals header.
  for (const col of Object.keys(HEADER_ALIASES) as CanonicalColumn[]) {
    const aliases = HEADER_ALIASES[col].map(normalizeHeader);
    for (let i = 0; i < normHeaders.length; i++) {
      if (used.has(i)) continue;
      const nh = normHeaders[i];
      if (!nh) continue;
      if (aliases.includes(nh)) {
        // Avoid stealing "note" from watermark_note if "notes" exists: canonical alias lists already split.
        map[col] = i;
        used.add(i);
        break;
      }
    }
  }
  return map;
}

function cellDisplay(cell: CellLike | string | number | null | undefined): string {
  if (cell == null) return '';
  if (typeof cell === 'string') return cell;
  if (typeof cell === 'number') return String(cell);
  if (cell.w != null) return String(cell.w);
  if (cell.v == null) return '';
  if (cell.t === 'd' && cell.v instanceof Date) {
    return formatDisplayDate({
      year: cell.v.getUTCFullYear(),
      month: cell.v.getUTCMonth() + 1,
      day: cell.v.getUTCDate(),
    });
  }
  return String(cell.v);
}

function cellRaw(cell: CellLike | string | number | null | undefined): { v: unknown; t?: string } {
  if (cell == null) return { v: null };
  if (typeof cell === 'string') return { v: cell, t: 's' };
  if (typeof cell === 'number') return { v: cell, t: 'n' };
  return { v: cell.v, t: cell.t };
}

function isBareNumber(s: string): boolean {
  return /^\d+(\.\d+)?$/.test(s.trim());
}

/**
 * Coerce a date cell to display text: keep formatted .w verbatim, but turn
 * raw Excel serials (no date format) into DD-MM-YYYY.
 */
export function coerceDateCell(cell: CellLike | string | number | null | undefined): string {
  if (cell == null) return '';
  const { v, t } = cellRaw(cell);
  const w = cellDisplay(cell).trim();
  if (v instanceof Date) {
    return formatDisplayDate({
      year: v.getUTCFullYear(),
      month: v.getUTCMonth() + 1,
      day: v.getUTCDate(),
    });
  }
  const rawIsSerial =
    (t === 'n' && typeof v === 'number') ||
    (typeof v === 'string' && isBareNumber(v)) ||
    (typeof v === 'number');
  if (rawIsSerial) {
    const num = typeof v === 'number' ? v : parseFloat(String(v));
    // If .w carries a real date format (has separators or month names), keep it verbatim.
    if (w && !isBareNumber(w)) return w;
    if (Number.isFinite(num) && num > 0) {
      const d = excelSerialToUtcDate(num);
      return formatDisplayDate({
        year: d.getUTCFullYear(),
        month: d.getUTCMonth() + 1,
        day: d.getUTCDate(),
      });
    }
  }
  if (w) return w;
  return typeof v === 'string' ? v.trim() : '';
}

/**
 * Coerce a time cell to display text: keep formatted .w verbatim, but turn raw
 * fractional day serials into HH:MM:SS.
 */
export function coerceTimeCell(cell: CellLike | string | number | null | undefined): string {
  if (cell == null) return '';
  const { v, t } = cellRaw(cell);
  const w = cellDisplay(cell).trim();
  if (v instanceof Date) {
    return formatDisplayTime({ h: v.getUTCHours(), m: v.getUTCMinutes(), s: v.getUTCSeconds() });
  }
  const numeric =
    typeof v === 'number' || (typeof v === 'string' && /^0?\.\d+$/.test(v.trim()));
  if (numeric) {
    const num = typeof v === 'number' ? v : parseFloat(String(v));
    // Formatted with a colon? Keep the display text verbatim.
    if (w.includes(':')) return w;
    const frac = num >= 1 ? num - Math.floor(num) : num;
    if (Number.isFinite(frac) && frac >= 0) {
      let total = Math.round(frac * 86400);
      total = ((total % 86400) + 86400) % 86400;
      const h = Math.floor(total / 3600);
      const m = Math.floor((total % 3600) / 60);
      const s = total % 60;
      return formatDisplayTime({ h, m, s });
    }
  }
  if (t === 'n' && typeof v === 'number') {
    const p = parseTimeParts(String(v));
    if (p) return formatDisplayTime(p);
  }
  if (w) return w;
  return typeof v === 'string' ? v.trim() : '';
}

/** Truthy interpretation for keep_original cells. */
export function isTruthyCell(cell: CellLike | string | number | null | undefined): boolean {
  if (cell == null) return false;
  if (typeof cell === 'boolean') return cell;
  const { v, t } = cellRaw(cell);
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (t === 'b') return Boolean(v);
  const w = cellDisplay(cell).trim().toLowerCase();
  if (['true', 'yes', 'y', '1', 'x', 'keep', 'phone', 'original', 't', '✓', 'ya', 'benar'].includes(w)) return true;
  if (['false', 'no', 'n', '0', '', 'none', 'na', 'n/a'].includes(w)) return false;
  return false;
}

/** Build records from a matrix of cells. First non-empty row is the header. */
export function parseRecordMatrix(matrix: (CellLike | string | number | null | undefined)[][]): ParsedWorkbook {
  const warnings: string[] = [];
  let headerIdx = -1;
  for (let r = 0; r < matrix.length; r++) {
    const row = matrix[r] ?? [];
    const nonEmpty = row.filter((c) => cellDisplay(c).trim() !== '').length;
    if (nonEmpty >= 2) {
      headerIdx = r;
      break;
    }
  }
  if (headerIdx < 0) {
    return { rows: [], headers: [], columnMap: {}, sheetName: '', warnings: ['No header row found'] };
  }
  const headers = (matrix[headerIdx] ?? []).map((c) => cellDisplay(c).trim());
  const columnMap = detectColumns(headers);
  const required: CanonicalColumn[] = ['new_date', 'new_time', 'latitude', 'longitude', 'accuracy', 'elevation'];
  const missingCols = required.filter((c) => columnMap[c] == null);
  if (missingCols.length) warnings.push('Missing columns: ' + missingCols.join(', '));

  const get = (row: (CellLike | string | number | null | undefined)[], col: CanonicalColumn) => {
    const i = columnMap[col];
    if (i == null) return null;
    return row[i] ?? null;
  };

  const rows: ExcelRecord[] = [];
  for (let r = headerIdx + 1; r < matrix.length; r++) {
    const row = matrix[r] ?? [];
    if (row.every((c) => cellDisplay(c).trim() === '')) continue;
    const text = (col: CanonicalColumn) => {
      const c = get(row, col);
      return c == null ? '' : cellDisplay(c).trim();
    };
    const dateText = coerceDateCell(get(row, 'new_date') as CellLike);
    const timeText = coerceTimeCell(get(row, 'new_time') as CellLike);
    const fields: FieldMap = {};
    if (dateText) fields.date = dateText;
    if (timeText) fields.time = timeText;
    const lat = text('latitude');
    if (lat) fields.latitude = lat;
    const lng = text('longitude');
    if (lng) fields.longitude = lng;
    const acc = text('accuracy');
    if (acc) fields.accuracy = acc;
    const elev = text('elevation');
    if (elev) fields.elevation = elev;
    const note = text('watermark_note');
    if (note) fields.note = note;

    const raw: Record<string, string> = {};
    for (const col of Object.keys(columnMap) as CanonicalColumn[]) {
      const c = get(row, col);
      raw[col] = c == null ? '' : cellDisplay(c).trim();
    }

    const record: ExcelRecord = {
      rowIndex: r,
      recordId: text('record_id') || undefined,
      block: text('block_name') || undefined,
      site: text('site_name') || undefined,
      activity: text('activity') || undefined,
      sourceFilename: text('source_filename') || undefined,
      keepOriginal: isTruthyCell(get(row, 'keep_original') as CellLike),
      notes: text('notes') || undefined,
      fields,
      raw,
      display: {
        record_id: raw.record_id,
        block_name: raw.block_name,
        site_name: raw.site_name,
        activity: raw.activity,
        source_filename: raw.source_filename,
        new_date: dateText,
        new_time: timeText,
        latitude: raw.latitude,
        longitude: raw.longitude,
        accuracy: raw.accuracy,
        elevation: raw.elevation,
        watermark_note: raw.watermark_note,
        keep_original: raw.keep_original,
        notes: raw.notes,
      },
    };
    if (!record.sourceFilename && !record.recordId && !record.block && !record.site) {
      warnings.push(`Row ${r + 1} has no filename, record id, or block/site — cannot match`);
    }
    rows.push(record);
  }
  return { rows, headers, columnMap, sheetName: '', warnings };
}

/** Read a worksheet into a cell matrix preserving .w display text. */
export function sheetToCellMatrix(ws: XLSX.WorkSheet): CellLike[][] {
  const ref = ws['!ref'];
  if (!ref) return [];
  const range = XLSX.utils.decode_range(ref);
  const out: CellLike[][] = [];
  for (let r = range.s.r; r <= range.e.r; r++) {
    const row: CellLike[] = [];
    for (let c = range.s.c; c <= range.e.c; c++) {
      const cell = ws[XLSX.utils.encode_cell({ r, c })] as XLSX.CellObject | undefined;
      if (!cell) {
        row.push({ w: '', v: null });
      } else {
        row.push({ w: cell.w, v: cell.v, t: cell.t, z: cell.z ? String(cell.z) : undefined });
      }
    }
    out.push(row);
  }
  return out;
}

/** List the worksheet names of an uploaded workbook. */
export function listWorkbookSheets(data: Uint8Array | ArrayBuffer): string[] {
  const wb = XLSX.read(data as ArrayBuffer, { type: 'array', bookSheets: true });
  return [...(wb.SheetNames ?? [])];
}

/** Parse an uploaded .xlsx / .xls / .csv file. Optionally pick a worksheet by name. */
export function parseWorkbook(data: Uint8Array | ArrayBuffer, sheetNameOpt?: string): ParsedWorkbook {
  // TODO: verify SheetJS read options across 0.20.3 builds.
  const wb = XLSX.read(data as ArrayBuffer, {
    type: 'array',
    cellNF: true,
    cellText: true,
  });
  const names = wb.SheetNames ?? [];
  const sheetName = sheetNameOpt && names.includes(sheetNameOpt) ? sheetNameOpt : names[0];
  if (!sheetName) {
    return { rows: [], headers: [], columnMap: {}, sheetName: '', warnings: ['Workbook has no sheets'] };
  }
  const ws = wb.Sheets[sheetName];
  const matrix = sheetToCellMatrix(ws);
  const parsed = parseRecordMatrix(matrix);
  parsed.sheetName = sheetName;
  return parsed;
}

export const TEMPLATE_HEADERS = [
  'record_id',
  'block_name',
  'site_name',
  'activity',
  'source_filename',
  'new_date',
  'new_time',
  'latitude',
  'longitude',
  'acc',
  'elevation',
  'watermark_note',
  'keep_original',
  'notes',
];

/** Downloadable sample template workbook. */
export function buildSampleTemplate(): Uint8Array {
  const ws = XLSX.utils.aoa_to_sheet([
    TEMPLATE_HEADERS,
    [
      'REC-001',
      'BlockA',
      'Site1',
      'Activity1',
      'FS-0001_ACC.jpg',
      '12-03-2026',
      '09:14:22',
      '27.1234',
      '88.4567',
      '6.0000',
      '120.5',
      'Gate 12',
      '',
      'Example row: change ACC only',
    ],
    [
      'REC-002',
      'BlockA',
      'Site1',
      'Activity2',
      'FS-0002_double_semi.jpg',
      '12-03-2026',
      '10:02:10',
      '27.1300',
      '88.4600',
      '4.2',
      '118.0',
      'Bridge east',
      '',
      'Example row: double watermark',
    ],
  ]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Corrections');
  const out = XLSX.write(wb, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer;
  return new Uint8Array(out);
}

/** Build an xlsx workbook from an array-of-arrays, returning bytes. */
export function workbookBytesFromSheets(sheets: { name: string; aoa: unknown[][] }[]): Uint8Array {
  const wb = XLSX.utils.book_new();
  for (const s of sheets) {
    const ws = XLSX.utils.aoa_to_sheet(s.aoa);
    // Widen columns a little for readability.
    const cols = (s.aoa[0] ?? []).map(() => ({ wch: 18 }));
    ws['!cols'] = cols;
    XLSX.utils.book_append_sheet(wb, ws, s.name.slice(0, 31));
  }
  const out = XLSX.write(wb, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer;
  return new Uint8Array(out);
}

export { parseDateParts, parseTimeParts };
