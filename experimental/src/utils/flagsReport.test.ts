import test from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import { buildFlagsReport, REPORT_COLUMNS, batchStats, reportRow } from './flagsReport';
import type { PhotoRecord } from '../types';
import { emptyActions, defaultStyle } from '../types';

function mkRecord(over: Partial<PhotoRecord>): PhotoRecord {
  const base: PhotoRecord = {
    id: 'p1',
    originalPath: 'Batch/a.jpg',
    filename: 'a.jpg',
    outputPath: 'Batch/a_stamped.jpg',
    matched: true,
    width: 1600,
    height: 1200,
    originalBytes: new Uint8Array(),
    outputBytes: new Uint8Array(),
    beforeUrl: '',
    afterUrl: '',
    before: { accuracy: '5.089' },
    exifBefore: {},
    excel: { accuracy: '6.0000' },
    final: { accuracy: '6.0000' },
    actions: { ...emptyActions(), accuracy: 'update' },
    diff: {
      date: 'kept (blank)', time: 'kept (blank)', latitude: 'kept (blank)', longitude: 'kept (blank)',
      accuracy: 'updated', elevation: 'kept (blank)', note: 'kept (blank)',
    },
    clusters: [],
    primarySide: 'left',
    hasDouble: false,
    boxes: [],
    duplicateBox: false,
    flags: [],
    phoneStorage: false,
    phoneReasons: [],
    doubleRule: 'remove-left-keep-right',
    editMethod: 'surgical',
    style: defaultStyle(),
    status: 'processed',
    byteIdentical: false,
    updatedFields: ['accuracy'],
    unchangedFields: ['date', 'time', 'latitude', 'longitude', 'elevation', 'note'],
    exifUpdatedTags: ['GPSHPositioningError'],
    ocrEngine: 'local',
    ocrExact: true,
    aiUsed: false,
    ocrRawText: '',
    originalMetadataPreserved: true,
  };
  return { ...base, ...over };
}

test('flagsReport: three sheets with required columns and rows', () => {
  const r1 = mkRecord({ id: 'p1', filename: 'a.jpg', recordId: 'REC-1', block: 'BlockA', site: 'Site1' });
  const r2 = mkRecord({
    id: 'p2',
    filename: 'b.jpg',
    recordId: 'REC-2',
    hasDouble: true,
    flags: [
      { code: 'DOUBLE_WATERMARK', message: 'Two watermark cards found' },
      { code: 'PHONE_STORAGE', message: 'Filename looks like phone storage' },
    ],
    phoneStorage: true,
    ocrEngine: 'ai',
  });
  const r3 = mkRecord({ id: 'p3', filename: 'c.jpg', status: 'skipped', byteIdentical: true, exifUpdatedTags: [] });

  const bytes = buildFlagsReport([r1, r2, r3]);
  const wb = XLSX.read(bytes, { type: 'array' });
  assert.deepEqual(wb.SheetNames, ['Flags Report', 'Double Watermarks', 'All Processed']);

  const flagsAoa = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets['Flags Report'], { header: 1 });
  assert.deepEqual(flagsAoa[0], [...REPORT_COLUMNS]);
  assert.equal(flagsAoa.length, 2); // header + only flagged record (r2)
  const row = flagsAoa[1] as string[];
  assert.equal(row[0], 'REC-2');
  assert.equal(row[4], 'b.jpg');
  assert.equal(row[6], 'DOUBLE_WATERMARK, PHONE_STORAGE');
  assert.equal(row[7], 'remove-left-keep-right');
  assert.equal(row[8], 'Yes');

  const doubleAoa = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets['Double Watermarks'], { header: 1 });
  assert.equal(doubleAoa.length, 2);

  const allAoa = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets['All Processed'], { header: 1 });
  assert.equal(allAoa.length, 4);
  assert.equal((allAoa[1] as string[]).length, REPORT_COLUMNS.length);

  const stats = batchStats([r1, r2, r3]);
  assert.equal(stats.total, 3);
  assert.equal(stats.edited, 2);
  assert.equal(stats.doubleWm, 1);
  assert.equal(stats.keptOriginal, 1);
  assert.equal(stats.failed, 0);
  assert.equal(reportRow(r1)[27], 'Yes');
});
