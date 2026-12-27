// JPEG segment split and rebuild. APP1..APP15 and COM segments are carried verbatim.

export const MARKER_SOI = 0xd8;
export const MARKER_EOI = 0xd9;
export const MARKER_SOS = 0xda;
export const MARKER_APP0 = 0xe0;
export const MARKER_APP1 = 0xe1;
export const MARKER_APP2 = 0xe2;
export const MARKER_APP15 = 0xef;
export const MARKER_COM = 0xfe;

export interface JpegSegment {
  marker: number;
  /** Offset in the source buffer (marker byte FF). */
  offset: number;
  /** Payload only (without marker and length). */
  data: Uint8Array;
  /** Marker + length + payload, byte-identical to the source. */
  raw: Uint8Array;
}

export interface JpegStructure {
  soi: Uint8Array;
  segments: JpegSegment[];
  /** SOS marker segment + entropy-coded data + EOI, kept verbatim. */
  scan: Uint8Array;
  trailing: Uint8Array;
}

function isStandaloneMarker(m: number): boolean {
  return m === 0x01 || (m >= 0xd0 && m <= 0xd7);
}

/** Split a JPEG byte stream into header segments and scan data. */
export function splitJpeg(bytes: Uint8Array): JpegStructure {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== MARKER_SOI) {
    throw new Error('Not a JPEG stream (missing SOI)');
  }
  const soi = bytes.slice(0, 2);
  const segments: JpegSegment[] = [];
  let pos = 2;
  let scan = new Uint8Array(0);
  let trailing = new Uint8Array(0);

  while (pos < bytes.length) {
    if (bytes[pos] !== 0xff) {
      // Corrupt gap: keep the rest as trailing bytes so nothing is lost.
      trailing = bytes.slice(pos);
      break;
    }
    const markerStart = pos;
    // Skip fill bytes (FF FF ...).
    while (pos < bytes.length && bytes[pos] === 0xff) pos++;
    if (pos >= bytes.length) break;
    const marker = bytes[pos];
    pos++;
    if (marker === MARKER_SOS) {
      // Scan runs to EOI. Find the last FF D9.
      let end = bytes.length;
      for (let i = bytes.length - 2; i >= pos; i--) {
        if (bytes[i] === 0xff && bytes[i + 1] === MARKER_EOI) {
          end = i + 2;
          break;
        }
      }
      scan = bytes.slice(markerStart, end);
      trailing = bytes.slice(end);
      break;
    }
    if (marker === MARKER_EOI) {
      trailing = bytes.slice(markerStart);
      break;
    }
    if (isStandaloneMarker(marker)) {
      const raw = bytes.slice(markerStart, pos);
      segments.push({ marker, offset: markerStart, data: new Uint8Array(0), raw });
      continue;
    }
    if (pos + 2 > bytes.length) {
      trailing = bytes.slice(markerStart);
      break;
    }
    const len = (bytes[pos] << 8) | bytes[pos + 1];
    if (len < 2 || pos + len > bytes.length) {
      trailing = bytes.slice(markerStart);
      break;
    }
    const end = pos + len;
    const raw = bytes.slice(markerStart, end);
    const data = bytes.slice(pos + 2, end);
    segments.push({ marker, offset: markerStart, data, raw });
    pos = end;
  }

  return { soi, segments, scan, trailing };
}

/** Rebuild a JPEG stream from its parts, byte-exact. */
export function rebuildJpeg(structure: JpegStructure): Uint8Array {
  const parts: Uint8Array[] = [structure.soi];
  for (const seg of structure.segments) parts.push(seg.raw);
  if (structure.scan.length) parts.push(structure.scan);
  if (structure.trailing.length) parts.push(structure.trailing);
  return concatBytes(parts);
}

export function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function isExifApp1(seg: JpegSegment): boolean {
  if (seg.marker !== MARKER_APP1 || seg.data.length < 6) return false;
  return (
    seg.data[0] === 0x45 && // E
    seg.data[1] === 0x78 && // x
    seg.data[2] === 0x69 && // i
    seg.data[3] === 0x66 && // f
    seg.data[4] === 0x00 &&
    seg.data[5] === 0x00
  );
}

export function isXmpApp1(seg: JpegSegment): boolean {
  if (seg.marker !== MARKER_APP1) return false;
  const head = asciiOf(seg.data, 0, Math.min(seg.data.length, 29));
  return head.startsWith('http://ns.adobe.com/xap/1.0/');
}

export function isIccApp2(seg: JpegSegment): boolean {
  if (seg.marker !== MARKER_APP2) return false;
  return asciiOf(seg.data, 0, Math.min(seg.data.length, 12)) === 'ICC_PROFILE\0';
}

function asciiOf(data: Uint8Array, start: number, end: number): string {
  let s = '';
  for (let i = start; i < end; i++) s += String.fromCharCode(data[i]);
  return s;
}

export function findExifSegment(structure: JpegStructure): JpegSegment | null {
  return structure.segments.find(isExifApp1) ?? null;
}

/** Build a full APP1 raw segment (FF E1 + length + payload) from an Exif payload that starts with "Exif\0\0". */
export function buildApp1Raw(exifPayload: Uint8Array): Uint8Array {
  const len = exifPayload.length + 2;
  if (len > 0xffff) throw new Error('EXIF payload too large for one APP1 segment');
  const out = new Uint8Array(4 + exifPayload.length);
  out[0] = 0xff;
  out[1] = MARKER_APP1;
  out[2] = (len >> 8) & 0xff;
  out[3] = len & 0xff;
  out.set(exifPayload, 4);
  return out;
}

/**
 * Replace the Exif APP1 segment in a JPEG.
 * Drops only the old Exif APP1, inserts the new one after the last APP0.
 * Every other segment (XMP APP1, ICC APP2, IPTC APP13, COM, ...) is copied raw,
 * so it survives byte-identical by construction.
 */
export function replaceExifSegment(bytes: Uint8Array, newApp1Raw: Uint8Array | null): Uint8Array {
  const structure = splitJpeg(bytes);
  const kept = structure.segments.filter((s) => !isExifApp1(s));
  let lastApp0 = -1;
  for (let i = 0; i < kept.length; i++) {
    if (kept[i].marker === MARKER_APP0) lastApp0 = i;
  }
  const parts: Uint8Array[] = [structure.soi];
  let inserted = newApp1Raw == null;
  for (let i = 0; i < kept.length; i++) {
    parts.push(kept[i].raw);
    if (!inserted && i === lastApp0) {
      parts.push(newApp1Raw as Uint8Array);
      inserted = true;
    }
  }
  if (!inserted) {
    // No APP0: insert directly after SOI (before the first segment).
    parts.splice(1, 0, newApp1Raw as Uint8Array);
  }
  if (structure.scan.length) parts.push(structure.scan);
  if (structure.trailing.length) parts.push(structure.trailing);
  return concatBytes(parts);
}

/** Return raw segment bytes for inspection/tests. */
export function segmentRawByMarker(bytes: Uint8Array, marker: number): Uint8Array[] {
  return splitJpeg(bytes)
    .segments.filter((s) => s.marker === marker)
    .map((s) => s.raw);
}

/** True when the stream carries the given byte sequence as a whole segment. */
export function hasRawSegment(bytes: Uint8Array, raw: Uint8Array): boolean {
  const segs = splitJpeg(bytes).segments;
  return segs.some((s) => bytesEqual(s.raw, raw));
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
