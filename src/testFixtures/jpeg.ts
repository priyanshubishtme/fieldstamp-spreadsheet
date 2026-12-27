// Shared JPEG fixture builder for node:test siblings.
import piexif from 'piexifjs';
import { buildApp1Raw, concatBytes } from '../utils/jpegMeta';

export function strBytes(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

export function lenSegment(marker: number, payload: Uint8Array): Uint8Array {
  const len = payload.length + 2;
  const out = new Uint8Array(4 + payload.length);
  out[0] = 0xff;
  out[1] = marker;
  out[2] = (len >> 8) & 0xff;
  out[3] = len & 0xff;
  out.set(payload, 4);
  return out;
}

export function makeExifPayload(): Uint8Array {
  const dump = piexif.dump({
    '0th': { 271: 'FieldCam', 272: 'FC-1' },
    Exif: {
      36867: '2026:03:12 09:14:22',
      36868: '2026:03:12 09:14:22',
    },
    GPS: {},
    Interop: {},
    '1st': {},
    thumbnail: null,
  }) as string;
  const out = new Uint8Array(dump.length);
  for (let i = 0; i < dump.length; i++) out[i] = dump.charCodeAt(i) & 0xff;
  return out;
}

export interface JpegFixture {
  bytes: Uint8Array;
  xmpRaw: Uint8Array;
  iccRaw: Uint8Array;
  iptcRaw: Uint8Array;
  comRaw: Uint8Array;
  app0Raw: Uint8Array;
  exifRaw: Uint8Array;
}

export function buildFixtureJpeg(): JpegFixture {
  const soi = new Uint8Array([0xff, 0xd8]);
  const app0 = lenSegment(0xe0, strBytes('JFIF\0\x01\x01\0\0\x01\0\x01\0\0'));
  const xmp = lenSegment(0xe1, strBytes('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF/></x:xmpmeta>'));
  const icc = lenSegment(0xe2, strBytes('ICC_PROFILE\0\x01\x01' + 'FAKEICC-PROFILE-BYTES-' + '\x00\x11\x22\x33'));
  const iptc = lenSegment(0xed, strBytes('Photoshop 3.0\0' + '8BIM\x04\x04\0\0\0\0\0\x05IPTC!'));
  const com = lenSegment(0xfe, strBytes('Field survey comment - keep me'));
  const exif = buildApp1Raw(makeExifPayload());
  const dqt = lenSegment(0xdb, new Uint8Array([0x00, 0x11, 0x22, 0x33]));
  const sosPayload = new Uint8Array([0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]);
  const sos = lenSegment(0xda, sosPayload);
  const entropy = new Uint8Array([0x12, 0x34, 0xff, 0x00, 0x56, 0x78]);
  const eoi = new Uint8Array([0xff, 0xd9]);

  const bytes = concatBytes([soi, app0, xmp, exif, icc, iptc, com, dqt, sos, entropy, eoi]);
  return {
    bytes,
    xmpRaw: xmp,
    iccRaw: icc,
    iptcRaw: iptc,
    comRaw: com,
    app0Raw: app0,
    exifRaw: exif,
  };
}
