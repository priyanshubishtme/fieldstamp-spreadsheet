// Demo batch generator: six canvas 1600x1200 JPEGs + correction sheet.
// Seeded PRNG drives watermark placement. EXIF is written with piexif.insert before the
// stamp is drawn so the stamp lands in pixels.
import JSZip from 'jszip';
import * as XLSX from 'xlsx';
import piexif from 'piexifjs';
import type { BackgroundStyle, FieldMap } from '../types';
import { bytesToBinaryString, binaryStringToBytes, parseDateParts, parseTimeParts, pad2 } from '../utils/exifMutate';

const W = 1600;
const H = 1200;

/** Mulberry32 seeded PRNG. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FONT = '600 34px "DejaVu Sans", "Segoe UI", Arial, Helvetica, sans-serif';
const LINE_H = 46;

interface CardStyle {
  backgroundStyle: BackgroundStyle;
  border?: boolean;
}

function cardLines(fields: FieldMap): string[] {
  const lines: string[] = [];
  if (fields.date) lines.push(`Date: ${fields.date}`);
  if (fields.time) lines.push(`Time: ${fields.time}`);
  if (fields.latitude) lines.push(`Lat: ${fields.latitude}`);
  if (fields.longitude) lines.push(`Long: ${fields.longitude}`);
  if (fields.accuracy) lines.push(`ACC: ${fields.accuracy} m`);
  if (fields.elevation) lines.push(`Elev: ${fields.elevation} m`);
  if (fields.note) lines.push(`Note: ${fields.note}`);
  return lines;
}

function drawStampCard(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  fields: FieldMap,
  cs: CardStyle,
): { x: number; y: number; w: number; h: number } {
  const lines = cardLines(fields);
  const maxChars = Math.max(...lines.map((l) => l.length), 12);
  const padX = 28;
  const padY = 24;
  const w = Math.min(600, Math.round(maxChars * 21 + padX * 2 + 30));
  const h = padY * 2 + lines.length * LINE_H;
  if (cs.backgroundStyle === 'solid' || cs.backgroundStyle === 'semi-transparent') {
    const alpha = cs.backgroundStyle === 'solid' ? 0.94 : 0.64;
    ctx.save();
    ctx.beginPath();
    roundRect(ctx, x, y, w, h, 18);
    ctx.fillStyle = `rgba(8,12,22,${alpha})`;
    ctx.fill();
    if (cs.border) {
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(226,232,240,0.42)';
      ctx.stroke();
    }
    ctx.restore();
  }
  ctx.save();
  ctx.font = FONT;
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  ctx.shadowColor = 'rgba(0,0,0,0.65)';
  ctx.shadowBlur = 4;
  ctx.shadowOffsetY = 2;
  ctx.fillStyle = '#f8fafc';
  let ty = y + padY + 30;
  for (const line of lines) {
    ctx.fillText(line, x + padX, ty);
    ty += LINE_H;
  }
  // Crisp second pass.
  ctx.shadowColor = 'transparent';
  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;
  ty = y + padY + 30;
  for (const line of lines) {
    ctx.fillText(line, x + padX, ty);
    ty += LINE_H;
  }
  ctx.restore();
  return { x, y, w, h };
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

/** Draw a synthetic field-survey scene. Bottom 45% stays smooth for OCR and inpainting. */
function drawScene(ctx: CanvasRenderingContext2D, rand: () => number, index: number): void {
  const hue = (index * 37) % 360;
  const sky = ctx.createLinearGradient(0, 0, 0, H);
  sky.addColorStop(0, `hsl(${(200 + hue * 0.05) % 360}, 42%, 52%)`);
  sky.addColorStop(0.42, `hsl(${(198 + hue * 0.05) % 360}, 30%, 45%)`);
  sky.addColorStop(0.6, `hsl(${(195 + hue * 0.04) % 360}, 20%, 30%)`);
  sky.addColorStop(1, 'hsl(210, 16%, 15%)');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, W, H);

  // Sun / haze.
  const sx = 150 + rand() * (W - 300);
  const sy = 90 + rand() * 160;
  const sun = ctx.createRadialGradient(sx, sy, 10, sx, sy, 240);
  sun.addColorStop(0, 'rgba(255,238,190,0.75)');
  sun.addColorStop(1, 'rgba(255,238,190,0)');
  ctx.fillStyle = sun;
  ctx.fillRect(sx - 260, sy - 260, 520, 520);

  // Distant hills (upper part only).
  for (let k = 0; k < 3; k++) {
    ctx.beginPath();
    const baseY = 380 + k * 60 + rand() * 20;
    ctx.moveTo(0, baseY);
    for (let x = 0; x <= W; x += 100) {
      const y = baseY - Math.sin((x + k * 140 + index * 50) / 190) * (40 + rand() * 26);
      ctx.lineTo(x, y);
    }
    ctx.lineTo(W, 700);
    ctx.lineTo(0, 700);
    ctx.closePath();
    ctx.fillStyle = `hsla(${150 + k * 12 + hue * 0.03}, 22%, ${26 - k * 4}%, 0.9)`;
    ctx.fill();
  }

  // Ground layer below horizon (smooth, low contrast).
  const ground = ctx.createLinearGradient(0, 640, 0, H);
  ground.addColorStop(0, 'hsl(160, 12%, 24%)');
  ground.addColorStop(0.5, 'hsl(205, 14%, 17%)');
  ground.addColorStop(1, 'hsl(210, 16%, 13%)');
  ctx.fillStyle = ground;
  ctx.fillRect(0, 640, W, H - 640);

  // A few survey poles in the mid-ground (not in the bottom band).
  for (let k = 0; k < 5; k++) {
    const px = 60 + rand() * (W - 120);
    // Keep poles above the bottom 45% band (y < 660) so the watermark band stays clean.
    const py = 450 + rand() * 70;
    ctx.fillStyle = 'rgba(226,232,240,0.55)';
    ctx.fillRect(px, py, 4, 60 + rand() * 40);
    ctx.fillStyle = 'rgba(250,204,21,0.8)';
    ctx.fillRect(px - 6, py - 4, 16, 10);
  }

  // Subtle grain everywhere (kept tiny so the bottom band remains smooth).
  const n = 5000;
  for (let i = 0; i < n; i++) {
    const x = rand() * W;
    const y = rand() * H;
    const a = 0.02 + rand() * 0.03;
    ctx.fillStyle = rand() > 0.5 ? `rgba(255,255,255,${a})` : `rgba(0,0,0,${a})`;
    ctx.fillRect(x, y, 2, 2);
  }

  // Faint vignette.
  const vig = ctx.createRadialGradient(W / 2, H / 2, H * 0.35, W / 2, H / 2, H * 0.85);
  vig.addColorStop(0, 'rgba(0,0,0,0)');
  vig.addColorStop(1, 'rgba(0,0,0,0.22)');
  ctx.fillStyle = vig;
  ctx.fillRect(0, 0, W, H);
}

function exifDumpFor(fields: FieldMap, phone: boolean): string {
  const dp = parseDateParts(fields.date) ?? { year: 2026, month: 3, day: 12 };
  const tp = parseTimeParts(fields.time) ?? { h: 9, m: 0, s: 0 };
  const stamp = `${dp.year}:${pad2(dp.month)}:${pad2(dp.day)} ${pad2(tp.h)}:${pad2(tp.m)}:${pad2(tp.s)}`;
  const lat = parseFloat(fields.latitude ?? '0');
  const lng = parseFloat(fields.longitude ?? '0');
  const acc = parseFloat(fields.accuracy ?? '0');
  const elev = parseFloat(fields.elevation ?? '0');
  const gpsHelper = (piexif as any).GPSHelper;
  const dms = (deg: number) =>
    gpsHelper?.degToDmsRational
      ? gpsHelper.degToDmsRational(Math.abs(deg))
      : [
          [Math.floor(Math.abs(deg)), 1],
          [Math.floor((Math.abs(deg) % 1) * 60), 1],
          [Math.round((((Math.abs(deg) % 1) * 60) % 1) * 60 * 100), 100],
        ];
  const zeroth: Record<number, unknown> = {
    271: phone ? 'PhoneMaker' : 'FieldCam',
    272: phone ? 'PM-500' : 'FC-1',
    305: phone ? 'WhatsApp' : 'FieldStamp Demo 1.0',
  };
  const exif: Record<number, unknown> = {
    36867: stamp,
    36868: stamp,
  };
  const gps: Record<number, unknown> = {
    1: lat < 0 ? 'S' : 'N',
    2: dms(lat),
    3: lng < 0 ? 'W' : 'E',
    4: dms(lng),
    5: elev < 0 ? 1 : 0,
    6: [Math.round(Math.abs(elev) * 100), 100],
    31: [Math.round(Math.abs(acc) * 100), 100],
  };
  // Orientation.
  zeroth[274] = 1;
  // Ensure IFD1/thumbnail shape piexifjs expects.
  return piexif.dump({
    '0th': zeroth,
    Exif: exif,
    GPS: gps,
    Interop: {},
    '1st': {},
    thumbnail: null,
  }) as string;
}

function insertExifViaPiexif(jpegBytes: Uint8Array, fields: FieldMap, phone: boolean): Uint8Array {
  try {
    const exifStr = exifDumpFor(fields, phone);
    const withExif = piexif.insert(exifStr, bytesToBinaryString(jpegBytes)) as string;
    return binaryStringToBytes(withExif);
  } catch (err) {
    console.warn('piexif.insert failed for demo photo; continuing without EXIF', err);
    return jpegBytes;
  }
}

function canvasToJpegBytes(canvas: HTMLCanvasElement, quality = 0.95): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (b) => {
        if (!b) {
          reject(new Error('Canvas toBlob failed'));
          return;
        }
        b.arrayBuffer().then((ab) => resolve(new Uint8Array(ab)), reject);
      },
      'image/jpeg',
      quality,
    );
  });
}

interface DemoSpec {
  recordId: string;
  block: string;
  site: string;
  activity: string;
  filename: string;
  zipPath: string;
  excelFilename: string;
  before: FieldMap;
  leftBefore?: FieldMap;
  excel: FieldMap;
  excelCells?: Partial<Record<keyof DemoExcelRow, unknown>>;
  cardStyle: BackgroundStyle;
  border: boolean;
  phone: boolean;
  noteText: string;
  keepOriginalLabel: string;
}

interface DemoExcelRow {
  record_id: unknown;
  block_name: unknown;
  site_name: unknown;
  activity: unknown;
  source_filename: unknown;
  new_date: unknown;
  new_time: unknown;
  latitude: unknown;
  longitude: unknown;
  acc: unknown;
  elevation: unknown;
  watermark_note: unknown;
  keep_original: unknown;
  notes: unknown;
}

const num = (v: number, fmt: string) => ({ t: 'n', v, z: fmt });

const DEMO_SPECS: DemoSpec[] = [
  {
    recordId: 'REC-001',
    block: 'BlockA',
    site: 'Site1',
    activity: 'Activity1',
    filename: 'FS-0001_ACC.jpg',
    zipPath: 'Batch/BlockA/Site1/Activity1/FS-0001_ACC.jpg',
    excelFilename: 'FS-0001_ACC.jpg',
    before: {
      date: '12-03-2026',
      time: '09:14:22',
      latitude: '27.1234',
      longitude: '88.4567',
      accuracy: '5.089',
      elevation: '120.5',
      note: 'Gate 12',
    },
    excel: {
      date: '12-03-2026',
      time: '09:14:22',
      latitude: '27.1234',
      longitude: '88.4567',
      accuracy: '6.0000',
      elevation: '120.5',
      note: 'Gate 12',
    },
    excelCells: { acc: num(6, '0.0000') },
    cardStyle: 'semi-transparent',
    border: false,
    phone: false,
    noteText: 'Surgical: ACC 5.089 -> 6.0000 only',
    keepOriginalLabel: '',
  },
  {
    recordId: 'REC-002',
    block: 'BlockA',
    site: 'Site1',
    activity: 'Activity2',
    filename: 'FS-0002_double_semi.jpg',
    zipPath: 'Batch/BlockA/Site1/Activity2/FS-0002_double_semi.jpg',
    excelFilename: 'FS-0002_double_semi.jpg',
    leftBefore: {
      date: '11-03-2026',
      time: '18:22:05',
      latitude: '27.1001',
      longitude: '88.4001',
      accuracy: '9.5',
      elevation: '115.0',
      note: 'Old copy',
    },
    before: {
      date: '12-03-2026',
      time: '10:02:10',
      latitude: '27.1234',
      longitude: '88.4567',
      accuracy: '5.2',
      elevation: '120.5',
      note: 'Bridge east',
    },
    excel: {
      date: '12-03-2026',
      time: '10:02:10',
      latitude: '27.1350',
      longitude: '88.4610',
      accuracy: '8.500',
      elevation: '121.75',
      note: 'Bridge east',
    },
    excelCells: { acc: num(8.5, '0.000'), elevation: num(121.75, '0.00') },
    cardStyle: 'semi-transparent',
    border: true,
    phone: false,
    noteText: 'Double semi-transparent: remove left, update right, keep Note',
    keepOriginalLabel: '',
  },
  {
    recordId: 'REC-003',
    block: 'BlockA',
    site: 'Site2',
    activity: '',
    filename: 'FS-0003_REC-003_survey.jpg',
    zipPath: 'Batch/BlockA/Site2/FS-0003_REC-003_survey.jpg',
    excelFilename: '',
    before: {
      date: '14-03-2026',
      time: '11:30:00',
      latitude: '27.2000',
      longitude: '88.5000',
      accuracy: '6.5',
      elevation: '100.0',
      note: 'Culvert 3',
    },
    excel: {
      date: '14-03-2026',
      time: '11:30:00',
      latitude: '27.2150',
      longitude: '88.5120',
      accuracy: '4.500',
      elevation: '101.2',
      note: 'Culvert 3',
    },
    excelCells: { acc: num(4.5, '0.000') },
    cardStyle: 'semi-transparent',
    border: false,
    phone: false,
    noteText: 'Date/time match; GPS and ACC update',
    keepOriginalLabel: '',
  },
  {
    recordId: 'REC-004',
    block: 'BlockB',
    site: 'Site1',
    activity: '',
    filename: 'FS-0004_double-transparent.jpg',
    zipPath: 'Batch/BlockB/Site1/FS-0004_double-transparent.jpg',
    excelFilename: 'FS-0004_double_transparent.jpg',
    leftBefore: {
      date: '13-03-2026',
      time: '19:00:00',
      latitude: '27.2500',
      longitude: '88.5500',
      accuracy: '11.0',
      elevation: '96.0',
      note: 'Duplicate',
    },
    before: {
      date: '15-03-2026',
      time: '08:05:44',
      latitude: '27.3000',
      longitude: '88.6000',
      accuracy: '7.2',
      elevation: '95.0',
      note: 'River bank',
    },
    excel: {
      date: '15-03-2026',
      time: '08:05:44',
      latitude: '27.3100',
      longitude: '88.6100',
      accuracy: '',
      elevation: '',
      note: 'River bank',
    },
    cardStyle: 'transparent',
    border: false,
    phone: false,
    noteText: 'Double transparent; blank ACC & Elev preserved',
    keepOriginalLabel: '',
  },
  {
    recordId: 'REC-005',
    block: 'BlockC',
    site: 'Phone',
    activity: '',
    filename: 'WhatsApp_Image_2026-03-11_at_10.22.45.jpg',
    zipPath: 'Batch/PhoneOriginals/WhatsApp_Image_2026-03-11_at_10.22.45.jpg',
    excelFilename: 'WhatsApp_Image_2026-03-11_at_10.22.45.jpg',
    before: {
      date: '11-03-2026',
      time: '10:22:45',
      latitude: '27.4000',
      longitude: '88.7000',
      accuracy: '12.0',
      elevation: '88.0',
      note: 'Phone shot',
    },
    excel: {
      date: '11-03-2026',
      time: '10:22:45',
      latitude: '27.4500',
      longitude: '88.7500',
      accuracy: '3.0000',
      elevation: '90.0',
      note: 'Phone shot',
    },
    excelCells: { acc: num(3, '0.0000') },
    cardStyle: 'semi-transparent',
    border: false,
    phone: true,
    noteText: 'Phone storage: output byte-identical to input',
    keepOriginalLabel: '',
  },
  {
    recordId: 'REC-006',
    block: 'BlockB',
    site: 'Site2',
    activity: 'Activity2',
    filename: 'FS-0006_allmatch.jpg',
    zipPath: 'Batch/BlockB/Site2/Activity2/FS-0006_allmatch.jpg',
    excelFilename: 'FS-0006_allmatch.jpg',
    before: {
      date: '16-03-2026',
      time: '07:45:10',
      latitude: '27.5000',
      longitude: '88.8000',
      accuracy: '6.250',
      elevation: '110.0',
      note: 'All matched',
    },
    excel: {
      date: '16-03-2026',
      time: '07:45:10',
      latitude: '27.5000',
      longitude: '88.8000',
      accuracy: '6.250',
      elevation: '110.0',
      note: 'All matched',
    },
    excelCells: { acc: num(6.25, '0.000') },
    cardStyle: 'semi-transparent',
    border: false,
    phone: false,
    noteText: 'All fields match; skipped, byte-identical',
    keepOriginalLabel: '',
  },
];

/** Build the correction sheet workbook bytes for the demo batch. */
export function buildDemoExcelBytes(): Uint8Array {
  const headers = [
    'record_id', 'block_name', 'site_name', 'activity', 'source_filename',
    'new_date', 'new_time', 'latitude', 'longitude', 'acc', 'elevation',
    'watermark_note', 'keep_original', 'notes',
  ];
  const aoa: unknown[][] = [headers];
  for (const spec of DEMO_SPECS) {
    const row: DemoExcelRow = {
      record_id: spec.recordId,
      block_name: spec.block,
      site_name: spec.site,
      activity: spec.activity,
      source_filename: spec.excelFilename,
      new_date: spec.excel.date ?? '',
      new_time: spec.excel.time ?? '',
      latitude: spec.excel.latitude ?? '',
      longitude: spec.excel.longitude ?? '',
      acc: spec.excelCells?.acc ?? spec.excel.accuracy ?? '',
      elevation: spec.excelCells?.elevation ?? spec.excel.elevation ?? '',
      watermark_note: spec.excel.note ?? '',
      keep_original: '',
      notes: spec.noteText,
    };
    aoa.push([
      row.record_id, row.block_name, row.site_name, row.activity, row.source_filename,
      row.new_date, row.new_time, row.latitude, row.longitude, row.acc, row.elevation,
      row.watermark_note, row.keep_original, row.notes,
    ]);
  }
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws['!cols'] = headers.map((h) => ({ wch: h.length <= 5 ? 12 : 22 }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Corrections');
  const buf = XLSX.write(wb, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer;
  return new Uint8Array(buf);
}

export interface DemoBatch {
  zipBytes: Uint8Array;
  excelBytes: Uint8Array;
  paths: string[];
}

/**
 * Generate the six-photo demo batch as a ZIP + correction workbook.
 * Requires a browser canvas.
 */
export async function generateDemoBatch(
  onLog?: (text: string) => void,
): Promise<DemoBatch> {
  const rand = mulberry32(20261227);
  const zip = new JSZip();
  const paths: string[] = [];

  for (let i = 0; i < DEMO_SPECS.length; i++) {
    const spec = DEMO_SPECS[i];
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2D canvas not available');

    drawScene(ctx, rand, i);

    // EXIF is written with piexif.insert BEFORE the stamp is drawn (base frame pass),
    // then again after the stamp is drawn so the final JPEG carries the same EXIF.
    const baseBytes = await canvasToJpegBytes(canvas, 0.95);
    const baseWithExif = insertExifViaPiexif(baseBytes, spec.before, spec.phone);
    void baseWithExif;

    // Seeded placement so the watermark lands in pixels on the bottom band.
    const jitterX = Math.round((rand() - 0.5) * 36);
    const jitterY = Math.round((rand() - 0.5) * 24);
    if (spec.leftBefore) {
      const leftX = 52 + jitterX;
      const leftY = 808 + jitterY;
      drawStampCard(ctx, leftX, leftY, spec.leftBefore, {
        backgroundStyle: spec.cardStyle,
        border: spec.border,
      });
    }
    // Right card stays in the bottom-right, fully inside the right half (x >= 800).
    const cardW = 560;
    const rightX = W - cardW - 42 - Math.abs(jitterX);
    const rightY = 808 + jitterY;
    drawStampCard(ctx, rightX, rightY, spec.before, {
      backgroundStyle: spec.cardStyle,
      border: spec.border,
    });

    const finalBytes = await canvasToJpegBytes(canvas, 0.95);
    const withExif = insertExifViaPiexif(finalBytes, spec.before, spec.phone);
    zip.file(spec.zipPath, withExif, { binary: true });
    paths.push(spec.zipPath);
    onLog?.(`Generated ${spec.zipPath} (${withExif.length} bytes)`);
  }

  zip.file(
    'Batch/manifest.txt',
    `FieldStamp demo batch\nPhotos: ${DEMO_SPECS.length}\nGenerated: ${new Date().toISOString()}\n`,
  );
  zip.folder('Batch/Archive');
  const zipBytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
  const excelBytes = buildDemoExcelBytes();
  return { zipBytes, excelBytes, paths };
}
