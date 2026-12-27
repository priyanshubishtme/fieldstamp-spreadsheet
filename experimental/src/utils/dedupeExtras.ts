// Extra-line dedup: collapses OCR noise and bullet-style duplicates of the same line.

const BULLET_PREFIX = /^(?:\s*(?:[-–—•·*>]+|\u2022|\u00b7|\*+)\s*)+/;
const LABEL_LINE =
  /^(?:note|notes|catatan|keterangan|ket|acc|accuracy|elev|elevation|alt|altitude|lat|latitude|lon|long|longitude|lng|gps|date|time|location|loc)\s*[:\-]?\s*$/i;
const KNOWN_LABEL =
  /^(note|notes|catatan|keterangan|acc|accuracy|elev|elevation|alt|altitude|lat|latitude|lon|long|longitude|lng|date|time|location)\s*[:\-]\s*/i;

/** Normalize a line for duplicate detection. */
export function lineKey(line: string): string {
  let s = line.replace(BULLET_PREFIX, '').trim();
  s = s.replace(/\s+/g, ' ').toLowerCase();
  // Strip trailing punctuation and OCR dust.
  s = s.replace(/[\s.;,:|_\-~]+$/g, '');
  // Canonicalize labels: "note - x" -> "note: x"
  s = s.replace(/^(note|notes|catatan|keterangan)\s*[:\-]\s*/i, (_m, l) => {
    const lab = String(l).toLowerCase();
    return (lab.startsWith('catatan') ? 'catatan' : lab.startsWith('keter') ? 'keterangan' : 'note') + ': ';
  });
  s = s.replace(/^(lat|latitude)\s*[:\-]\s*/i, 'lat: ');
  s = s.replace(/^(lon|long|longitude|lng)\s*[:\-]\s*/i, 'long: ');
  s = s.replace(/^(acc|accuracy)\s*[:\-]\s*/i, 'acc: ');
  s = s.replace(/^(elev|elevation|alt|altitude)\s*[:\-]\s*/i, 'elev: ');
  return s.trim();
}

function alnumRatio(s: string): number {
  const compact = s.replace(/\s+/g, '');
  if (compact.length === 0) return 0;
  const alnum = (compact.match(/[a-z0-9]/gi) ?? []).length;
  return alnum / compact.length;
}

/**
 * Clean and dedupe extra lines.
 * "Note: X", "-- Note: X" and "· Note: X" collapse to one entry.
 * Bare labels, junk fragments and lines contained in longer kept lines are removed.
 */
export function dedupeExtras(lines: string[], opts: { keepBareNote?: boolean } = {}): string[] {
  const out: string[] = [];
  const seen = new Set<string>();

  const cleaned: { text: string; key: string; label: string }[] = [];
  for (const raw of lines ?? []) {
    if (raw == null) continue;
    let s = String(raw).replace(BULLET_PREFIX, '').replace(/\s+/g, ' ').trim();
    if (!s) continue;
    if (LABEL_LINE.test(s)) continue;
    if (alnumRatio(s) < 0.45) continue;
    if (s.length < 2) continue;
    const key = lineKey(s);
    if (!key) continue;
    const labelMatch = key.match(/^([a-z]+):/);
    cleaned.push({ text: s, key, label: labelMatch ? labelMatch[1] : '' });
  }

  // First pass: exact key dedupe (keeps first occurrence, cleaned of bullets).
  const kept: { text: string; key: string; label: string }[] = [];
  for (const c of cleaned) {
    if (seen.has(c.key)) continue;
    seen.add(c.key);
    kept.push(c);
  }

  // Second pass: drop noise fragments contained in a longer kept line with the same label.
  const keys = kept.map((k) => k.key);
  for (let i = 0; i < kept.length; i++) {
    const c = kept[i];
    let isFragment = false;
    for (let j = 0; j < kept.length; j++) {
      if (i === j) continue;
      const other = kept[j];
      if (other.label !== c.label && c.label !== '') continue;
      if (other.key.length > c.key.length && other.key.includes(c.key)) {
        isFragment = true;
        break;
      }
    }
    if (isFragment) continue;
    // Drop lines that are just the same words in a different order (OCR re-read).
    const words = c.key.split(/\s+/).sort().join(' ');
    const dupWordOrder = out.some((o) => {
      const ok = lineKey(o);
      return ok !== c.key && ok.split(/\s+/).sort().join(' ') === words && c.key.split(/\s+/).length >= 3;
    });
    if (dupWordOrder) continue;
    out.push(c.text);
  }
  return out;
}

/** Split raw OCR text into lines, dropping empties. */
export function splitRawText(rawText: string | undefined): string[] {
  if (!rawText) return [];
  return rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

/** Remove lines that belong to known field values (so only extras remain). */
export function extrasFromRaw(rawText: string | undefined, fieldLines: string[]): string[] {
  const fieldKeys = new Set(fieldLines.map(lineKey).filter(Boolean));
  const fieldLabels = new Set(fieldLines.map((l) => (lineKey(l).match(/^([a-z]+):/) ?? [])[1] ?? ''));
  const candidates = splitRawText(rawText).filter((l) => {
    const k = lineKey(l);
    if (fieldKeys.has(k)) return false;
    const lab = (k.match(/^([a-z]+):/) ?? [])[1];
    if (lab && fieldLabels.has(lab)) return false;
    // Lines that start with a known label whose value was a field are not extras.
    if (KNOWN_LABEL.test(l)) {
      const kk = lineKey(l);
      if (fieldKeys.has(kk)) return false;
      const l2 = (kk.match(/^([a-z]+):/) ?? [])[1];
      if (l2 && fieldLabels.has(l2)) return false;
    }
    return true;
  });
  return dedupeExtras(candidates);
}
