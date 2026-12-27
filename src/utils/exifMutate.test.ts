import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mutateExif,
  readExifSummary,
  parseNumericValue,
  parseDateParts,
  parseTimeParts,
  toDmsRational,
  bytesToBinaryString,
  binaryStringToBytes,
  isUnparseableField,
} from './exifMutate';
import { splitJpeg, isXmpApp1, isIccApp2, bytesEqual, MARKER_COM, MARKER_APP1 } from './jpegMeta';
import { buildFixtureJpeg } from '../testFixtures/jpeg';

test('exifMutate: GPS-only mutation keeps XMP APP1, ICC APP2, IPTC APP13 and COM byte-identical', () => {
  const fx = buildFixtureJpeg();
  const res = mutateExif(fx.bytes, { latitude: '27.1234', longitude: '88.4567' });
  assert.ok(res.bytes !== fx.bytes);
  assert.ok(res.updatedTags.includes('GPSLatitude'));
  assert.ok(res.updatedTags.includes('GPSLongitude'));

  const st = splitJpeg(res.bytes);
  const xmp = st.segments.find(isXmpApp1);
  const icc = st.segments.find(isIccApp2);
  const com = st.segments.find((s) => s.marker === MARKER_COM);
  const iptc = st.segments.find((s) => s.marker === 0xed);
  assert.ok(xmp, 'XMP APP1 survives');
  assert.ok(icc, 'ICC APP2 survives');
  assert.ok(com, 'COM survives');
  assert.ok(iptc, 'IPTC APP13 survives');
  assert.ok(bytesEqual(xmp!.raw, fx.xmpRaw));
  assert.ok(bytesEqual(icc!.raw, fx.iccRaw));
  assert.ok(bytesEqual(com!.raw, fx.comRaw));
  assert.ok(bytesEqual(iptc!.raw, fx.iptcRaw));
  // Only one Exif APP1.
  assert.equal(st.segments.filter((s) => s.marker === MARKER_APP1).length, 2);

  const summary = readExifSummary(res.bytes);
  assert.ok(summary.gpsLatitude != null && Math.abs(summary.gpsLatitude - 27.1234) < 0.001);
  assert.ok(summary.gpsLongitude != null && Math.abs(summary.gpsLongitude - 88.4567) < 0.001);
  // Unchanged date survives.
  assert.equal(summary.dateTimeOriginal, '2026:03:12 09:14:22');
});

test('exifMutate: accuracy, elevation and date/time tags write and patch in place', () => {
  const fx = buildFixtureJpeg();
  const acc = mutateExif(fx.bytes, { accuracy: '6.0000', elevation: '130.5' });
  assert.ok(acc.updatedTags.includes('GPSHPositioningError'));
  assert.ok(acc.updatedTags.includes('GPSAltitude'));
  let summary = readExifSummary(acc.bytes);
  assert.ok(summary.gpsAccuracy != null && Math.abs(summary.gpsAccuracy - 6) < 0.01);
  assert.ok(summary.gpsAltitude != null && Math.abs(summary.gpsAltitude - 130.5) < 0.01);

  // Date-only patch keeps the existing time.
  const dateOnly = mutateExif(fx.bytes, { date: '2026-04-01' });
  summary = readExifSummary(dateOnly.bytes);
  assert.equal(summary.dateTimeOriginal, '2026:04:01 09:14:22');

  // Time-only patch keeps the existing date.
  const timeOnly = mutateExif(fx.bytes, { time: '17:45:00' });
  summary = readExifSummary(timeOnly.bytes);
  assert.equal(summary.dateTimeOriginal, '2026:03:12 17:45:00');
  assert.ok(timeOnly.updatedTags.includes('DateTimeOriginal'));
});

test('exifMutate: empty change returns the original reference', () => {
  const fx = buildFixtureJpeg();
  const res = mutateExif(fx.bytes, {});
  assert.equal(res.bytes, fx.bytes);
  assert.deepEqual(res.updatedTags, []);
});

test('exifMutate: value parsers', () => {
  assert.equal(parseNumericValue('27.1234'), 27.1234);
  assert.equal(parseNumericValue('5.089 m'), 5.089);
  assert.equal(parseNumericValue('±6.0000'), 6);
  assert.equal(parseNumericValue('-12.5'), -12.5);
  assert.ok(Math.abs((parseNumericValue("27° 30' 0\" N") as number) - 27.5) < 0.0001);
  assert.equal(parseNumericValue('n/a'), null);

  assert.deepEqual(parseDateParts('12-03-2026'), { year: 2026, month: 3, day: 12 });
  assert.deepEqual(parseDateParts('2026-03-12'), { year: 2026, month: 3, day: 12 });
  assert.deepEqual(parseDateParts('12/03/26'), { year: 2026, month: 3, day: 12 });
  assert.deepEqual(parseDateParts('12 Mar 2026'), { year: 2026, month: 3, day: 12 });
  assert.equal(parseDateParts('not a date'), null);

  assert.deepEqual(parseTimeParts('09:14:22'), { h: 9, m: 14, s: 22 });
  assert.deepEqual(parseTimeParts('9:14 PM'), { h: 21, m: 14, s: 0 });
  assert.deepEqual(parseTimeParts('12:00 AM'), { h: 0, m: 0, s: 0 });
  assert.deepEqual(parseTimeParts('0.5'), { h: 12, m: 0, s: 0 });

  assert.deepEqual(toDmsRational(27.5), [
    [27, 1],
    [30, 1],
    [0, 100],
  ]);
  assert.equal(isUnparseableField('accuracy', 'abc'), true);
  assert.equal(isUnparseableField('accuracy', '6.0000'), false);
  assert.equal(isUnparseableField('date', '12-03-2026'), false);
});

test('exifMutate: binary string roundtrip', () => {
  const bytes = new Uint8Array([0, 1, 127, 128, 255, 65, 10]);
  assert.ok(bytesEqual(binaryStringToBytes(bytesToBinaryString(bytes)), bytes));
});
