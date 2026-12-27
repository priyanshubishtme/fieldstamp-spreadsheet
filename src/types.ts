// Shared types for FieldStamp Batch Studio.

export type Field =
  | 'date'
  | 'time'
  | 'latitude'
  | 'longitude'
  | 'accuracy'
  | 'elevation'
  | 'note';

export const FIELDS: Field[] = [
  'date',
  'time',
  'latitude',
  'longitude',
  'accuracy',
  'elevation',
  'note',
];

export const FIELD_LABELS: Record<Field, string> = {
  date: 'Date',
  time: 'Time',
  latitude: 'Latitude',
  longitude: 'Longitude',
  accuracy: 'Accuracy',
  elevation: 'Elevation',
  note: 'Note',
};

export type Action = 'update' | 'matched-unchanged' | 'missing-in-excel' | 'issue-preserved';

export type FieldMap = Partial<Record<Field, string>>;

export type FieldActions = Record<Field, Action>;

export type Side = 'left' | 'right';

export interface Box {
  /** Normalized 0..1, left edge. */
  x: number;
  /** Normalized 0..1, top edge. */
  y: number;
  /** Normalized 0..1, width. */
  w: number;
  /** Normalized 0..1, height. */
  h: number;
}

export interface OcrWord {
  text: string;
  box: Box;
  conf?: number;
  line?: number;
}

export type BackgroundStyle = 'transparent' | 'semi-transparent' | 'solid';
export type StyleChoice = 'auto' | BackgroundStyle | 'clean-only';

export type OcrEngine = 'local' | 'ai' | 'heuristic' | 'none';

export interface WatermarkCluster {
  side: Side;
  box: Box;
  fields: FieldMap;
  rawText: string;
  lines?: string[];
  words?: OcrWord[];
  locationText?: string;
  backgroundStyle?: BackgroundStyle;
  textColor?: string;
  engine?: OcrEngine;
  /** True when all seven fields resolved with high confidence. */
  exact?: boolean;
  /** Extra non-field lines that should survive a redraw. */
  extras?: string[];
}

export type EditMethod = 'surgical' | 'full';

export type StatusFilter = 'all' | 'edited' | 'double' | 'phone' | 'pending';

export type DoubleRule = 'remove-left-keep-right' | 'keep-left-remove-right' | 'edit-left-only';

export type FlagCode =
  | 'DOUBLE_WATERMARK'
  | 'PHONE_STORAGE'
  | 'GPS_MISMATCH'
  | 'OCR_FALLBACK'
  | 'UNMATCHED'
  | 'AI_OCR'
  | 'FAILED';

export interface Flag {
  code: FlagCode;
  message: string;
}

export type EditBoxKind = 'new-stamp' | 'remove-wm';

export interface EditBox {
  id: string;
  kind: EditBoxKind;
  box: Box;
  side?: Side;
  /** Optional text line prefix for a new stamp. */
  label?: string;
}

export interface StyleOptions {
  backgroundStyle: StyleChoice;
  /** Font scale multiplier, 1 = matched text size. */
  fontScale: number;
  /** 0..1 opacity of the card background. */
  boxOpacity: number;
  textColor?: string;
}

export type DiffState = 'updated' | 'unchanged' | 'kept' | 'kept (blank)';

export interface PhotoRecord {
  id: string;
  originalPath: string;
  filename: string;
  outputPath: string;
  recordId?: string;
  block?: string;
  site?: string;
  activity?: string;
  excelRowIndex?: number;
  matchType?: string;
  matchScore?: number;
  matched: boolean;
  notes?: string;

  width: number;
  height: number;
  originalBytes: Uint8Array;
  outputBytes: Uint8Array;
  beforeUrl: string;
  afterUrl: string;

  before: FieldMap;
  exifBefore: FieldMap;
  excel: FieldMap;
  final: FieldMap;
  actions: FieldActions;
  diff: Record<Field, DiffState>;

  clusters: WatermarkCluster[];
  primarySide: Side;
  hasDouble: boolean;
  boxes: EditBox[];
  duplicateBox: boolean;

  flags: Flag[];
  phoneStorage: boolean;
  phoneReasons: string[];
  keepOriginalOverride?: boolean;
  doubleRule: DoubleRule;
  editMethod: EditMethod;
  style: StyleOptions;
  stampLabel?: string;

  status: 'pending' | 'processed' | 'skipped' | 'failed';
  error?: string;
  byteIdentical: boolean;

  updatedFields: Field[];
  unchangedFields: Field[];
  exifUpdatedTags: string[];
  ocrEngine: OcrEngine;
  ocrExact: boolean;
  aiUsed: boolean;
  ocrRawText: string;
  originalMetadataPreserved: boolean;
}

export interface LogLine {
  time: string;
  level: 'info' | 'warn' | 'error' | 'ok';
  text: string;
}

export interface BatchContext {
  block?: string;
  site?: string;
  activity?: string;
}

export function emptyActions(): FieldActions {
  return {
    date: 'missing-in-excel',
    time: 'missing-in-excel',
    latitude: 'missing-in-excel',
    longitude: 'missing-in-excel',
    accuracy: 'missing-in-excel',
    elevation: 'missing-in-excel',
    note: 'missing-in-excel',
  };
}

export function defaultStyle(): StyleOptions {
  return { backgroundStyle: 'auto', fontScale: 1, boxOpacity: 1 };
}

export function matchesStatusFilter(r: PhotoRecord, filter: StatusFilter): boolean {
  switch (filter) {
    case 'edited':
      return r.status === 'processed' && !r.byteIdentical;
    case 'double':
      return r.hasDouble;
    case 'phone':
      return r.phoneStorage;
    case 'pending':
      return r.status === 'pending';
    default:
      return true;
  }
}
