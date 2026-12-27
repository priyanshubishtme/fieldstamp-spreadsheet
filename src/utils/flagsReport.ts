// Three-sheet flags workbook builder: Flags Report, Double Watermarks, All Processed.
import type { FieldMap, PhotoRecord } from '../types';
import { FIELDS } from '../types';
import { workbookBytesFromSheets } from './xlsxParse';

export const REPORT_COLUMNS = [
  'Record ID',
  'Block',
  'Site',
  'Activity',
  'Original Filename',
  'Output ZIP Path',
  'Flags',
  'Double WM Action',
  'Phone Storage',
  'Before Date',
  'After Date',
  'Before Time',
  'After Time',
  'Before Lat',
  'After Lat',
  'Before Lng',
  'After Lng',
  'Before ACC',
  'After ACC',
  'Before Elevation',
  'After Elevation',
  'Before Note',
  'After Note',
  'Edit Method',
  'Fields Updated',
  'Fields Unchanged/Skipped',
  'EXIF Fields Updated',
  'Original Metadata Preserved',
  'OCR Engine',
] as const;

export type ReportColumn = (typeof REPORT_COLUMNS)[number];

export function doubleWmAction(r: PhotoRecord): string {
  if (!r.hasDouble) return '';
  return r.doubleRule;
}

function val(m: FieldMap, f: keyof FieldMap): string {
  const v = m[f];
  return v == null ? '' : String(v);
}

export function reportRow(r: PhotoRecord): (string | number)[] {
  const flags = r.flags.map((f) => f.code).join(', ');
  return [
    r.recordId ?? '',
    r.block ?? '',
    r.site ?? '',
    r.activity ?? '',
    r.filename,
    r.outputPath,
    flags,
    doubleWmAction(r),
    r.phoneStorage ? 'Yes' : 'No',
    val(r.before, 'date'),
    val(r.final, 'date'),
    val(r.before, 'time'),
    val(r.final, 'time'),
    val(r.before, 'latitude'),
    val(r.final, 'latitude'),
    val(r.before, 'longitude'),
    val(r.final, 'longitude'),
    val(r.before, 'accuracy'),
    val(r.final, 'accuracy'),
    val(r.before, 'elevation'),
    val(r.final, 'elevation'),
    val(r.before, 'note'),
    val(r.final, 'note'),
    r.editMethod,
    r.updatedFields.join(', '),
    r.unchangedFields.join(', '),
    r.exifUpdatedTags.join(', '),
    r.originalMetadataPreserved ? 'Yes' : 'No',
    r.ocrEngine,
  ];
}

/** Build flags-report.xlsx as bytes with three sheets. */
export function buildFlagsReport(records: PhotoRecord[]): Uint8Array {
  const header = [...REPORT_COLUMNS];
  const flagged = records.filter((r) => r.flags.length > 0);
  const doubles = records.filter((r) => r.hasDouble);
  const all = records;

  const sheet = (rows: PhotoRecord[]) => [header, ...rows.map(reportRow)];

  return workbookBytesFromSheets([
    { name: 'Flags Report', aoa: sheet(flagged) },
    { name: 'Double Watermarks', aoa: sheet(doubles) },
    { name: 'All Processed', aoa: sheet(all) },
  ]);
}

/** Summary counts for the header/status bar. */
export function batchStats(records: PhotoRecord[]): {
  total: number;
  edited: number;
  doubleWm: number;
  keptOriginal: number;
  failed: number;
  pending: number;
} {
  let edited = 0;
  let doubleWm = 0;
  let keptOriginal = 0;
  let failed = 0;
  let pending = 0;
  for (const r of records) {
    if (r.status === 'pending') pending++;
    if (r.status === 'failed') failed++;
    if (r.status === 'processed' && !r.byteIdentical) edited++;
    if (r.byteIdentical || r.status === 'skipped') keptOriginal++;
    if (r.hasDouble) doubleWm++;
  }
  return { total: records.length, edited, doubleWm, keptOriginal, failed, pending };
}

export { FIELDS };
