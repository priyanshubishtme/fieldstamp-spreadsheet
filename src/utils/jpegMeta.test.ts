import test from 'node:test';
import assert from 'node:assert/strict';
import {
  splitJpeg,
  rebuildJpeg,
  buildApp1Raw,
  replaceExifSegment,
  findExifSegment,
  isXmpApp1,
  isIccApp2,
  bytesEqual,
  MARKER_APP1,
  MARKER_APP2,
  MARKER_COM,
  MARKER_APP0,
} from './jpegMeta';
import { buildFixtureJpeg } from '../testFixtures/jpeg';

test('jpegMeta: split and rebuild is byte-exact', () => {
  const fx = buildFixtureJpeg();
  const st = splitJpeg(fx.bytes);
  const rebuilt = rebuildJpeg(st);
  assert.ok(bytesEqual(rebuilt, fx.bytes));
  assert.equal(st.segments.filter((s) => s.marker === MARKER_APP1).length, 2);
  assert.equal(st.segments.filter((s) => s.marker === MARKER_APP2).length, 1);
  assert.equal(st.segments.filter((s) => s.marker === MARKER_COM).length, 1);
  assert.ok(st.scan.length > 0);
  assert.ok(findExifSegment(st));
  assert.ok(st.segments.some(isXmpApp1));
  assert.ok(st.segments.some(isIccApp2));
});

test('jpegMeta: XMP APP1, ICC APP2 and COM survive replaceExifSegment byte-identical', () => {
  const fx = buildFixtureJpeg();
  const newExif = buildApp1Raw(
    (() => {
      const b = new Uint8Array(16);
      b.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 0);
      return b;
    })(),
  );
  const out = replaceExifSegment(fx.bytes, newExif);
  const st = splitJpeg(out);
  // New EXIF sits after APP0.
  const app0Idx = st.segments.findIndex((s) => s.marker === MARKER_APP0);
  assert.ok(st.segments[app0Idx + 1].marker === MARKER_APP1);
  assert.ok(bytesEqual(st.segments[app0Idx + 1].raw, newExif));
  // Only one Exif APP1 remains; the XMP APP1, ICC APP2 and COM are byte-identical.
  const xmp = st.segments.find(isXmpApp1);
  const icc = st.segments.find(isIccApp2);
  const com = st.segments.find((s) => s.marker === MARKER_COM);
  assert.ok(xmp && bytesEqual(xmp.raw, fx.xmpRaw));
  assert.ok(icc && bytesEqual(icc.raw, fx.iccRaw));
  assert.ok(com && bytesEqual(com.raw, fx.comRaw));
  assert.equal(st.segments.filter((s) => s.marker === MARKER_APP2).length, 1);
  // Scan data identical.
  assert.ok(bytesEqual(st.scan, splitJpeg(fx.bytes).scan));
});

test('jpegMeta: rejects non-JPEG input', () => {
  assert.throws(() => splitJpeg(new Uint8Array([1, 2, 3, 4])));
});
