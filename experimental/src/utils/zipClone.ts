// Verbatim ZIP clone with selective overwrite. Uses JSZip: load source, overwrite only edited
// entries at their exact nested paths, re-emit. Folders and untouched files pass through.
import JSZip from 'jszip';

export interface ZipEdit {
  /** Exact nested path inside the ZIP (forward slashes). */
  path: string;
  bytes: Uint8Array;
}

export interface CloneOptions {
  /** 'DEFLATE' (default) or 'STORE'. */
  compression?: 'DEFLATE' | 'STORE';
  /** Files larger than this are forced to STORE to avoid memory spikes. Default 64 MB. */
  storeAboveBytes?: number;
}

export interface ZipEntryInfo {
  path: string;
  dir: boolean;
  size: number;
}

export function normalizeZipPath(p: string): string {
  return String(p ?? '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/{2,}/g, '/');
}

/** Load a ZIP and list its entries (folders included). */
export async function listZipEntries(source: Uint8Array | ArrayBuffer): Promise<ZipEntryInfo[]> {
  const zip = await JSZip.loadAsync(source);
  const out: ZipEntryInfo[] = [];
  zip.forEach((relPath, file) => {
    out.push({
      path: relPath,
      dir: file.dir,
      size: file.dir ? 0 : ((file as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize ?? 0),
    });
  });
  return out;
}

/** Extract one entry as bytes. */
export async function readZipEntry(source: Uint8Array | ArrayBuffer, path: string): Promise<Uint8Array | null> {
  const zip = await JSZip.loadAsync(source);
  const file = zip.file(normalizeZipPath(path));
  if (!file) return null;
  const buf = await file.async('uint8array');
  return new Uint8Array(buf);
}

/**
 * Clone a ZIP: every entry keeps its exact path. Entries listed in `edits` are replaced;
 * all other entries and folder records pass through unchanged.
 */
export async function cloneZipWithEdits(
  source: Uint8Array | ArrayBuffer,
  edits: ZipEdit[] | Map<string, Uint8Array>,
  opts: CloneOptions = {},
): Promise<Uint8Array> {
  const zip = await JSZip.loadAsync(source);
  const editList: ZipEdit[] =
    edits instanceof Map ? Array.from(edits.entries()).map(([path, bytes]) => ({ path, bytes })) : edits;
  const compression = opts.compression ?? 'DEFLATE';
  const storeAbove = opts.storeAboveBytes ?? 64 * 1024 * 1024;

  for (const edit of editList) {
    const path = normalizeZipPath(edit.path);
    if (!path || path.endsWith('/')) continue;
    // Preserve the entry date if the path already exists.
    const existing = zip.file(path);
    const date = existing?.date ?? new Date();
    // JSZip stores a fresh Buffer; copy the view as a standalone Uint8Array.
    const data = new Uint8Array(edit.bytes.byteLength);
    data.set(edit.bytes);
    const useStore = data.byteLength > storeAbove;
    zip.file(path, data, {
      binary: true,
      date,
      createFolders: false,
      compression: useStore ? 'STORE' : compression,
    });
  }

  // Re-emit. Folder records present in the source stay in zip.files untouched.
  const out = await zip.generateAsync({
    type: 'uint8array',
    compression,
    compressionOptions: { level: 6 },
    platform: 'DOS',
  });
  return new Uint8Array(out);
}

/** Verify that untouched entries are content-identical after a clone (for self-checks/tests). */
export async function verifyClone(
  source: Uint8Array,
  clone: Uint8Array,
  editedPaths: string[],
): Promise<{ ok: boolean; mismatches: string[] }> {
  const a = await JSZip.loadAsync(source);
  const b = await JSZip.loadAsync(clone);
  const edited = new Set(editedPaths.map(normalizeZipPath));
  const mismatches: string[] = [];
  const namesA: string[] = [];
  a.forEach((p, f) => namesA.push(p + (f.dir ? '/' : '')));
  for (const raw of namesA) {
    const isDir = raw.endsWith('/');
    const p = isDir ? raw.slice(0, -1) : raw;
    const fb = b.file(p) ?? (isDir ? b.folder(p) : null);
    if (!fb) {
      mismatches.push(`missing:${p}`);
      continue;
    }
    if (isDir) continue;
    if (edited.has(p)) continue;
    const ba = await (a.file(p) as JSZip.JSZipObject).async('uint8array');
    const bb = await (fb as JSZip.JSZipObject).async('uint8array');
    if (!bytesEq(ba, bb)) mismatches.push(`changed:${p}`);
  }
  return { ok: mismatches.length === 0, mismatches };
}

function bytesEq(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Streaming path for very large archives (> 500 photos): server-side Node worker with
 * yauzl in and yazl out, or fflate in the browser. This helper notes the threshold and
 * is used by the export pipeline to log the chosen strategy.
 */
export const STREAM_THRESHOLD = 500;

export interface StreamPlan {
  stream: boolean;
  strategy: 'jszip' | 'fflate-browser' | 'node-yauzl-yazl';
}

export function planExportStrategy(photoCount: number, isBrowser: boolean): StreamPlan {
  if (photoCount <= STREAM_THRESHOLD) return { stream: false, strategy: 'jszip' };
  return { stream: true, strategy: isBrowser ? 'fflate-browser' : 'node-yauzl-yazl' };
}
