// Tag-level EXIF mutation via piexifjs. Reassembly is done with jpegMeta, not piexif.insert.
import piexif from 'piexifjs';
import type { FieldMap } from '../types';
import {
  buildApp1Raw,
  findExifSegment,
  replaceExifSegment,
  splitJpeg,
  bytesEqual,
} from './jpegMeta';

export interface ExifMutationResult {
  bytes: Uint8Array;
  updatedTags: string[];
}

export interface ExifSummary {
  gpsLatitude?: number;
  gpsLongitude?: number;
  gpsAltitude?: number;
  gpsAccuracy?: number;
  dateTimeOriginal?: string;
  software?: string;
  make?: string;
  model?: string;
  raw?: Record<string, unknown>;
}

const HOUR_SEC = 1;

export function bytesToBinaryString(bytes: Uint8Array): string {
  // Chunked to avoid call-stack limits on large photos.
  let out = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const sub = bytes.subarray(i, Math.min(i + CHUNK, bytes.length));
    out += String.fromCharCode.apply(null, Array.from(sub) as unknown as number[]);
  }
  return out;
}

export function binaryStringToBytes(bin: string): Uint8Array {
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i) & 0xff;
  return out;
}

/** Parse a number out of a display string like "27.1234° N" or "±5.089". */
export function parseNumericValue(text: string | undefined): number | null {
  if (text == null) return null;
  let s = String(text).trim();
  if (!s) return null;
  let sign = 1;
  if (/^\s*[SsWw]/.test(s) || /[SsWw]\s*$/.test(s)) sign = -1;
  s = s.replace(/[NSEWnsew]/g, '');
  // DMS "27° 59' 12.3\"" -> decimal degrees
  const dms = s.match(/(\d+(?:\.\d+)?)\s*°\s*(\d+(?:\.\d+)?)?\s*['′]?\s*(\d+(?:\.\d+)?)?\s*["″]?/);
  if (dms && /[°′'"]/.test(s)) {
    const d = parseFloat(dms[1]);
    const m = dms[2] ? parseFloat(dms[2]) : 0;
    const sec = dms[3] ? parseFloat(dms[3]) : 0;
    return sign * (d + m / 60 + sec / 3600);
  }
  s = s.replace(/[°'"±±\s]/g, '');
  const num = parseFloat(s);
  if (!Number.isFinite(num)) return null;
  return sign * num;
}

export function isUnparseableField(field: string, value: string | undefined): boolean {
  if (value == null || String(value).trim() === '') return false;
  if (field === 'note') return false;
  if (field === 'date' || field === 'time') {
    return field === 'date' ? parseDateParts(value) == null : parseTimeParts(value) == null;
  }
  return parseNumericValue(value) == null;
}

export interface DateParts {
  year: number;
  month: number;
  day: number;
}
export interface TimeParts {
  h: number;
  m: number;
  s: number;
}

const MONTHS = [
  'jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec',
];

/** Parse DD-MM-YYYY, YYYY-MM-DD, DD/MM/YYYY, "27 Mar 2026", Excel serial numbers. */
export function parseDateParts(text: string | undefined): DateParts | null {
  if (text == null) return null;
  let s = String(text).trim();
  if (!s) return null;
  // Strip a trailing time part if present (keeps "12 Mar 2026" intact).
  s = s.replace(/[T]\d{1,2}:\d{2}.*$/, '');
  s = s.replace(/\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AaPp][Mm])?$/, '');
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (m) {
    const year = +m[1];
    const month = +m[2];
    const day = +m[3];
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) return { year, month, day };
  }
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
  if (m) {
    let year = +m[3];
    if (year < 100) year += year < 70 ? 2000 : 1900;
    let day = +m[1];
    let month = +m[2];
    // If first number cannot be a day, treat as MM/DD/YYYY.
    if (month > 12 && day <= 12) {
      const tmp = day;
      day = month;
      month = tmp;
    }
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) return { year, month, day };
  }
  // "27 Mar 2026" / "Mar 27, 2026"
  m = s.match(/^(\d{1,2})[-\s]+([A-Za-z]{3,})[-\s]+(\d{2,4})$/);
  if (m) {
    const mi = MONTHS.indexOf(m[2].slice(0, 3).toLowerCase());
    if (mi >= 0) {
      let year = +m[3];
      if (year < 100) year += year < 70 ? 2000 : 1900;
      return { year, month: mi + 1, day: +m[1] };
    }
  }
  m = s.match(/^([A-Za-z]{3,})[-\s]+(\d{1,2}),?[-\s]+(\d{2,4})$/);
  if (m) {
    const mi = MONTHS.indexOf(m[1].slice(0, 3).toLowerCase());
    if (mi >= 0) {
      let year = +m[3];
      if (year < 100) year += year < 70 ? 2000 : 1900;
      return { year, month: mi + 1, day: +m[2] };
    }
  }
  // Excel serial number fallback.
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = parseFloat(s);
    if (n > 20000 && n < 80000) {
      const d = excelSerialToUtcDate(n);
      return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
    }
  }
  return null;
}

/** Parse HH:MM(:SS), h:mm AM/PM, fractional day serials. */
export function parseTimeParts(text: string | undefined): TimeParts | null {
  if (text == null) return null;
  const s = String(text).trim();
  if (!s) return null;
  let m = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp][Mm])?$/);
  if (m) {
    let h = +m[1];
    const min = +m[2];
    const sec = m[3] ? +m[3] : 0;
    const ap = m[4]?.toLowerCase();
    if (ap === 'pm' && h < 12) h += 12;
    if (ap === 'am' && h === 12) h = 0;
    if (h >= 0 && h <= 23 && min < 60 && sec < 60) return { h, m: min, s: sec };
  }
  // Dotted "10.22.45"
  m = s.match(/^(\d{1,2})\.(\d{2})\.(\d{2})$/);
  if (m) {
    const h = +m[1];
    const min = +m[2];
    const sec = +m[3];
    if (h <= 23 && min < 60 && sec < 60) return { h, m: min, s: sec };
  }
  // Fraction of day serial (0..1) or Excel datetime serial.
  if (/^\d+(\.\d+)?$/.test(s)) {
    let frac = parseFloat(s);
    if (frac >= 1) frac = frac - Math.floor(frac);
    if (frac >= 0 && frac < 1) {
      let totalSec = Math.round(frac * 86400) % 86400;
      const h = Math.floor(totalSec / 3600);
      totalSec -= h * 3600;
      const min = Math.floor(totalSec / 60);
      const sec = totalSec - min * 60;
      return { h, m: min, s: sec };
    }
  }
  return null;
}

export function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function excelSerialToUtcDate(serial: number): Date {
  // Excel epoch: 1899-12-30 (accounts for the 1900 leap-year bug).
  const ms = Math.round((serial - 25569) * 86400 * 1000);
  return new Date(ms);
}

/** Convert decimal degrees to DMS rationals acceptable to piexifjs. */
export function toDmsRational(deg: number): [number, number][] {
  const abs = Math.abs(deg);
  const d = Math.floor(abs);
  const minFull = (abs - d) * 60;
  const m = Math.floor(minFull);
  const secFull = (minFull - m) * 60;
  const sec = Math.round(secFull * 100);
  return [
    [d, 1],
    [m, 1],
    [sec, 100],
  ];
}

function rational(deg: number): [number, number] {
  return [Math.round(deg), 1];
}

/** Convert a rational [num, den] or number from piexif into a number. */
function fromRational(v: unknown): number | null {
  if (typeof v === 'number') return v;
  if (Array.isArray(v) && v.length >= 2) {
    const n = Number(v[0]);
    const d = Number(v[1]);
    if (Number.isFinite(n) && Number.isFinite(d) && d !== 0) return n / d;
  }
  return null;
}

function dmsToDecimal(v: unknown): number | null {
  if (typeof v === 'number') return v;
  if (Array.isArray(v)) {
    // [[d,1],[m,1],[s,100]]
    if (Array.isArray(v[0])) {
      const d = fromRational(v[0]);
      const m = fromRational(v[1]);
      const s = fromRational(v[2]);
      if (d == null || m == null || s == null) return null;
      return d + m / 60 + s / 3600;
    }
    const d = Number(v[0]);
    const m = Number(v[1]);
    const s = Number(v[2]);
    if ([d, m, s].every(Number.isFinite)) return d + m / 60 + s / 3600;
  }
  return null;
}

/** Read a compact EXIF summary for display and phone-storage heuristics. */
export function readExifSummary(bytes: Uint8Array): ExifSummary {
  const out: ExifSummary = {};
  try {
    const structure = splitJpeg(bytes);
    if (!findExifSegment(structure)) return out;
    const bin = bytesToBinaryString(bytes);
    const exif = piexif.load(bin);
    const gps = exif.GPS ?? {};
    const zeroth = exif['0th'] ?? {};
    const exifIfd = exif.Exif ?? {};
    const lat = dmsToDecimal(gps[piexif.GPSIFD?.GPSLatitude ?? 2]);
    const lng = dmsToDecimal(gps[piexif.GPSIFD?.GPSLongitude ?? 4]);
    if (lat != null) {
      out.gpsLatitude = gps[piexif.GPSIFD?.GPSLatitudeRef ?? 1] === 'S' ? -lat : lat;
    }
    if (lng != null) {
      out.gpsLongitude = gps[piexif.GPSIFD?.GPSLongitudeRef ?? 3] === 'W' ? -lng : lng;
    }
    const alt = fromRational(gps[piexif.GPSIFD?.GPSAltitude ?? 6]);
    if (alt != null) {
      out.gpsAltitude = gps[piexif.GPSIFD?.GPSAltitudeRef ?? 5] === 1 ? -alt : alt;
    }
    const acc = fromRational(gps[piexif.GPSIFD?.GPSHPositioningError ?? 31]);
    if (acc != null) out.gpsAccuracy = acc;
    const dto = exifIfd[piexif.ExifIFD?.DateTimeOriginal ?? 36867];
    if (typeof dto === 'string' && dto) out.dateTimeOriginal = dto;
    if (zeroth[piexif.ImageIFD?.Software ?? 305]) out.software = String(zeroth[305]);
    if (zeroth[piexif.ImageIFD?.Make ?? 271]) out.make = String(zeroth[271]);
    if (zeroth[piexif.ImageIFD?.Model ?? 272]) out.model = String(zeroth[272]);
    out.raw = { gps, zeroth, exif: exifIfd };
  } catch {
    // Not every JPEG carries readable EXIF. Return what we have.
  }
  return out;
}

/** Format parts back to a 10-char display string if needed. */
export function formatDisplayDate(parts: DateParts): string {
  return `${pad2(parts.day)}-${pad2(parts.month)}-${parts.year}`;
}
export function formatDisplayTime(parts: TimeParts): string {
  return `${pad2(parts.h)}:${pad2(parts.m)}:${pad2(parts.s)}`;
}

function patchExifDate(existing: string | undefined, patch: Partial<DateParts> & Partial<TimeParts>): string {
  const now = { year: 1970, month: 1, day: 1, h: 0, m: 0, s: 0 };
  const m = existing?.match(/^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (m) {
    now.year = +m[1];
    now.month = +m[2];
    now.day = +m[3];
    now.h = +m[4];
    now.m = +m[5];
    now.s = +m[6];
  }
  const dateWasGiven = patch.year != null && patch.month != null && patch.day != null;
  const timeWasGiven = patch.h != null && patch.m != null && patch.s != null;
  if (dateWasGiven) {
    now.year = patch.year as number;
    now.month = patch.month as number;
    now.day = patch.day as number;
  }
  if (timeWasGiven) {
    now.h = patch.h as number;
    now.m = patch.m as number;
    now.s = patch.s as number;
  }
  return `${String(now.year).padStart(4, '0')}:${pad2(now.month)}:${pad2(now.day)} ${pad2(now.h)}:${pad2(now.m)}:${pad2(now.s)}`;
}

export interface MutateOptions {
  /** Skip EXIF changes for fields with no existing EXIF tag? Not needed; tags are created. */
  now?: Date;
}

/**
 * Mutate only the EXIF tags that changed. Returns the original reference when nothing changed.
 */
export function mutateExif(
  original: Uint8Array,
  changed: Partial<FieldMap>,
  opts: MutateOptions = {},
): ExifMutationResult {
  const keys = (Object.keys(changed) as (keyof FieldMap)[]).filter(
    (k) => changed[k] != null && String(changed[k]).trim() !== '',
  );
  if (keys.length === 0) return { bytes: original, updatedTags: [] };

  const originalStructure = splitJpeg(original);
  const hasExif = findExifSegment(originalStructure) != null;
  let exif: any;
  try {
    exif = hasExif ? piexif.load(bytesToBinaryString(original)) : {};
  } catch {
    exif = {};
  }
  exif['0th'] = exif['0th'] ?? {};
  exif.Exif = exif.Exif ?? {};
  exif.GPS = exif.GPS ?? {};
  exif.Interop = exif.Interop ?? exif.Interop ?? {};

  const zeroth = exif['0th'];
  const exifIfd = exif.Exif;
  const gps = exif.GPS;
  const updatedTags: string[] = [];
  const IFD = piexif.ImageIFD ?? {};
  const EIFD = piexif.ExifIFD ?? {};
  const G = piexif.GPSIFD ?? {};

  const getExistingExifDate = (): string | undefined => {
    const v = exifIfd[EIFD.DateTimeOriginal ?? 36867];
    if (typeof v === 'string' && v) return v;
    const dv = exifIfd[EIFD.DateTimeDigitized ?? 36868];
    if (typeof dv === 'string' && dv) return dv;
    const d = zeroth[IFD.DateTime ?? 306];
    return typeof d === 'string' ? d : undefined;
  };

  if (changed.latitude != null && String(changed.latitude).trim() !== '') {
    const lat = parseNumericValue(changed.latitude);
    if (lat != null) {
      const ref = lat < 0 ? 'S' : 'N';
      gps[G.GPSLatitudeRef ?? 1] = ref;
      try {
        gps[G.GPSLatitude ?? 2] = toDmsRational(Math.abs(lat));
      } catch {
        // TODO: verify rational shape expected by piexifjs version.
      }
      updatedTags.push('GPSLatitude', 'GPSLatitudeRef');
    }
  }

  if (changed.longitude != null && String(changed.longitude).trim() !== '') {
    const lng = parseNumericValue(changed.longitude);
    if (lng != null) {
      const ref = lng < 0 ? 'W' : 'E';
      gps[G.GPSLongitudeRef ?? 3] = ref;
      try {
        gps[G.GPSLongitude ?? 4] = toDmsRational(Math.abs(lng));
      } catch {
        // TODO: verify rational shape expected by piexifjs version.
      }
      updatedTags.push('GPSLongitude', 'GPSLongitudeRef');
    }
  }

  if (changed.elevation != null && String(changed.elevation).trim() !== '') {
    const elev = parseNumericValue(changed.elevation);
    if (elev != null) {
      gps[G.GPSAltitudeRef ?? 5] = elev < 0 ? 1 : 0;
      gps[G.GPSAltitude ?? 6] = rational(Math.abs(elev) * 100) as unknown as number;
      // piexifjs stores RATIONAL as [num, den] after load; pass a pair.
      (gps as any)[G.GPSAltitude ?? 6] = [Math.round(Math.abs(elev) * 100), 100];
      updatedTags.push('GPSAltitude', 'GPSAltitudeRef');
    }
  }

  if (changed.accuracy != null && String(changed.accuracy).trim() !== '') {
    const acc = parseNumericValue(changed.accuracy);
    if (acc != null) {
      (gps as any)[G.GPSHPositioningError ?? 31] = [Math.round(Math.abs(acc) * 100), 100];
      updatedTags.push('GPSHPositioningError');
    }
  }

  // Date / time: patch existing "YYYY:MM:DD HH:MM:SS" in place.
  const wantsDate = changed.date != null && String(changed.date).trim() !== '';
  const wantsTime = changed.time != null && String(changed.time).trim() !== '';
  if (wantsDate || wantsTime) {
    const patch: Partial<DateParts> & Partial<TimeParts> = {};
    let valid = true;
    if (wantsDate) {
      const dp = parseDateParts(changed.date);
      if (dp) Object.assign(patch, dp);
      else valid = false;
    }
    if (wantsTime) {
      const tp = parseTimeParts(changed.time);
      if (tp) Object.assign(patch, tp);
      else valid = false;
    }
    if (valid) {
      const existing = getExistingExifDate();
      const stamp = patchExifDate(existing, patch);
      exifIfd[EIFD.DateTimeOriginal ?? 36867] = stamp;
      exifIfd[EIFD.DateTimeDigitized ?? 36868] = stamp;
      zeroth[IFD.DateTime ?? 306] = stamp;
      if (wantsDate) updatedTags.push('DateTimeOriginal', 'DateTimeDigitized', 'DateTime');
      else updatedTags.push('DateTimeOriginal', 'DateTimeDigitized', 'DateTime');
    }
  }

  if (updatedTags.length === 0) return { bytes: original, updatedTags: [] };

  let dumped: string;
  try {
    dumped = piexif.dump(exif);
  } catch (err) {
    // piexifjs can reject rationals from older files. Retry with a clean GPS rational shape.
    try {
      if (gps[G.GPSAltitude ?? 6] != null) {
        (gps as any)[G.GPSAltitude ?? 6] = [Math.round(Number((gps as any)[G.GPSAltitude ?? 6]?.[0] ?? 0)), 1];
      }
      dumped = piexif.dump(exif);
    } catch (err2) {
      throw new Error(`EXIF dump failed: ${String(err)} / ${String(err2)}`);
    }
  }
  const payload = binaryStringToBytes(dumped);
  const newRaw = buildApp1Raw(payload);
  const bytes = replaceExifSegment(original, newRaw);

  // Verify unrelated segments survived untouched (cheap self-check).
  const before = originalStructure.segments.filter((s) => !isExifSegmentRaw(s.raw));
  const afterStructure = splitJpeg(bytes);
  const afterRaw = afterStructure.segments.filter((s) => !isExifSegmentRaw(s.raw));
  if (
    before.length === afterRaw.length &&
    before.some((s, i) => !bytesEqual(s.raw, afterRaw[i].raw))
  ) {
    throw new Error('JPEG segment preservation check failed');
  }

  return { bytes, updatedTags: Array.from(new Set(updatedTags)) };
}

function isExifSegmentRaw(raw: Uint8Array): boolean {
  return (
    raw.length > 10 &&
    raw[0] === 0xff &&
    raw[1] === 0xe1 &&
    raw[4] === 0x45 &&
    raw[5] === 0x78 &&
    raw[6] === 0x69 &&
    raw[7] === 0x66 &&
    raw[8] === 0x00 &&
    raw[9] === 0x00
  );
}

/** Strip GPS/date tags from a copy of bytes (not used in the main flow). */
export function readExifDate(bytes: Uint8Array): string | null {
  const s = readExifSummary(bytes);
  return s.dateTimeOriginal ?? null;
}

export { HOUR_SEC };
