import test from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import {
  normalizeHeader,
  detectColumns,
  coerceDateCell,
  coerceTimeCell,
  isTruthyCell,
  parseRecordMatrix,
  parseWorkbook,
  listWorkbookSheets,
  buildSampleTemplate,
  sheetToCellMatrix,
} from './xlsxParse';
import { excelSerialToUtcDate } from './exifMutate';

const serialFor = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d) / 86400000 + 25569;

test('xlsxParse: header aliasing maps all canonical columns', () => {
  const headers = [
    'Record ID', 'Block', 'Site', 'Activity', 'filename', 'date', 'time',
    'lat', 'long', 'accuracy', 'altitude', 'stamp_note', 'keep original', 'notes',
  ];
  const map = detectColumns(headers);
  assert.equal(map.record_id, 0);
  assert.equal(map.block_name, 1);
  assert.equal(map.site_name, 2);
  assert.equal(map.activity, 3);
  assert.equal(map.source_filename, 4);
  assert.equal(map.new_date, 5);
  assert.equal(map.new_time, 6);
  assert.equal(map.latitude, 7);
  assert.equal(map.longitude, 8);
  assert.equal(map.accuracy, 9);
  assert.equal(map.elevation, 10);
  assert.equal(map.watermark_note, 11);
  assert.equal(map.keep_original, 12);
  assert.equal(map.notes, 13);
  assert.equal(normalizeHeader('  Accuracy  (m) '), 'accuracy_m');
  assert.equal(detectColumns(['new_date']).new_date, 0);
  assert.equal(detectColumns(['new_time']).new_time, 0);
});

test('xlsxParse: serial date + fractional time coercion and .w display verbatim', () => {
  const serial = serialFor(2026, 3, 12);
  const d = excelSerialToUtcDate(serial);
  assert.equal(d.getUTCFullYear(), 2026);
  assert.equal(d.getUTCMonth() + 1, 3);
  assert.equal(d.getUTCDate(), 12);

  // Raw serial with no date format -> DD-MM-YYYY.
  assert.equal(coerceDateCell({ t: 'n', v: serial, w: String(serial) }), '12-03-2026');
  assert.equal(coerceDateCell({ t: 'n', v: serial }), '12-03-2026');
  // .w with a real date format is carried verbatim.
  assert.equal(coerceDateCell({ t: 'n', v: serial, w: '12/03/26' }), '12/03/26');
  // Text date carried verbatim.
  assert.equal(coerceDateCell({ t: 's', v: '2026-03-12', w: '2026-03-12' }), '2026-03-12');
  assert.equal(coerceDateCell({ t: 's', v: '27/12/2026' }), '27/12/2026');
  assert.equal(coerceDateCell(null), '');

  // Fractional day -> HH:MM:SS unless .w is a formatted time.
  assert.equal(coerceTimeCell({ t: 'n', v: 0.5, w: '0.5' }), '12:00:00');
  const t = (9 * 3600 + 14 * 60 + 22) / 86400;
  assert.equal(coerceTimeCell({ t: 'n', v: t }), '09:14:22');
  assert.equal(coerceTimeCell({ t: 'n', v: 0.25, w: '6:00 AM' }), '6:00 AM');
  assert.equal(coerceTimeCell({ t: 's', v: '09:14:22', w: '09:14:22' }), '09:14:22');
  assert.equal(coerceTimeCell('0.75'), '18:00:00');
});

test('xlsxParse: keep_original truthiness', () => {
  for (const v of ['TRUE', 'true', 'yes', '1', 'x', 1, true]) assert.equal(isTruthyCell(v as never), true, String(v));
  for (const v of ['', 'FALSE', 'no', '0', 0, false, null, undefined]) assert.equal(isTruthyCell(v as never), false, String(v));
});

test('xlsxParse: matrix parsing keeps display strings verbatim (6.0000 stays 6.0000)', () => {
  const matrix = [
    ['record_id', 'block_name', 'site_name', 'activity', 'source_filename', 'new_date', 'new_time', 'latitude', 'longitude', 'acc', 'elevation', 'watermark_note', 'keep_original', 'notes'],
    [
      { w: 'REC-001', v: 'REC-001' },
      { w: 'BlockA', v: 'BlockA' },
      { w: 'Site1', v: 'Site1' },
      { w: 'Act1', v: 'Act1' },
      { w: 'FS-0001_ACC.jpg', v: 'FS-0001_ACC.jpg' },
      { w: '12-03-2026', v: '12-03-2026' },
      { w: '09:14:22', v: '09:14:22' },
      { w: '27.1234', v: '27.1234' },
      { w: '88.4567', v: '88.4567' },
      { w: '6.0000', v: 6, t: 'n' },
      { w: '120.5', v: '120.5' },
      { w: 'Gate 12', v: 'Gate 12' },
      { w: 'TRUE', v: true, t: 'b' },
      { w: 'note text', v: 'note text' },
    ],
  ];
  const parsed = parseRecordMatrix(matrix);
  assert.equal(parsed.rows.length, 1);
  const r = parsed.rows[0];
  assert.equal(r.recordId, 'REC-001');
  assert.equal(r.block, 'BlockA');
  assert.equal(r.site, 'Site1');
  assert.equal(r.activity, 'Act1');
  assert.equal(r.sourceFilename, 'FS-0001_ACC.jpg');
  assert.equal(r.keepOriginal, true);
  assert.equal(r.fields.accuracy, '6.0000');
  assert.equal(r.fields.date, '12-03-2026');
  assert.equal(r.fields.time, '09:14:22');
  assert.equal(r.fields.latitude, '27.1234');
  assert.equal(r.fields.longitude, '88.4567');
  assert.equal(r.fields.elevation, '120.5');
  assert.equal(r.fields.note, 'Gate 12');
});

test('xlsxParse: worksheet list and sheet selection pick the requested sheet', () => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([
      ['record_id', 'filename', 'acc'],
      ['REC-001', 'a.jpg', '1.0'],
    ]),
    'Notes',
  );
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([
      ['record_id', 'filename', 'acc'],
      ['REC-002', 'b.jpg', '2.0'],
      ['REC-003', 'c.jpg', '3.0'],
    ]),
    'Corrections',
  );
  const bytes = new Uint8Array(XLSX.write(wb, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer);
  assert.deepEqual(listWorkbookSheets(bytes), ['Notes', 'Corrections']);
  // Default is the first sheet.
  assert.equal(parseWorkbook(bytes).sheetName, 'Notes');
  assert.equal(parseWorkbook(bytes).rows.length, 1);
  // Selected sheet wins.
  const picked = parseWorkbook(bytes, 'Corrections');
  assert.equal(picked.sheetName, 'Corrections');
  assert.equal(picked.rows.length, 2);
  assert.equal(picked.rows[0].recordId, 'REC-002');
  // Unknown sheet name falls back to the first sheet.
  assert.equal(parseWorkbook(bytes, 'Missing').sheetName, 'Notes');
});

test('xlsxParse: sample template roundtrips through XLSX and blanks stay absent', () => {
  const bytes = buildSampleTemplate();
  const wb = XLSX.read(bytes, { type: 'array', cellNF: true, cellText: true });
  assert.ok(wb.SheetNames.length >= 1);
  const matrix = sheetToCellMatrix(wb.Sheets[wb.SheetNames[0]]);
  assert.ok(matrix.length >= 3);
  const parsed = parseWorkbook(bytes);
  assert.equal(parsed.rows.length, 2);
  assert.equal(parsed.rows[0].fields.accuracy, '6.0000');
  assert.equal(parsed.rows[0].fields.date, '12-03-2026');
  assert.equal(parsed.rows[0].fields.time, '09:14:22');
  assert.equal(parsed.rows[0].keepOriginal, false);
  assert.equal(parsed.rows[0].fields.note, 'Gate 12');
});
