import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { cloneZipWithEdits, verifyClone, listZipEntries, readZipEntry } from './zipClone';

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

test('zipClone: 6-entry fixture, 5 entries byte-identical, 1 overwritten, folders intact', async () => {
  const zip = new JSZip();
  const entries: Record<string, Uint8Array> = {
    'Batch/BlockA/Site1/photo1.jpg': enc('JPEG-ONE-original-bytes'),
    'Batch/BlockA/Site1/photo2.jpg': enc('JPEG-TWO-original-bytes'),
    'Batch/BlockA/Site2/photo3.jpg': enc('JPEG-THREE-original-bytes'),
    'Batch/BlockB/Site1/photo4.jpg': enc('JPEG-FOUR-original-bytes'),
    'Batch/BlockB/phone5.jpg': enc('PHONE-original-bytes-untouched'),
    'Batch/manifest.txt': enc('non-image file, keep byte for byte'),
  };
  for (const [p, b] of Object.entries(entries)) zip.file(p, b);
  zip.folder('Batch/empty-folder');
  const source = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });

  const editedPath = 'Batch/BlockA/Site1/photo2.jpg';
  const newBytes = enc('JPEG-TWO-EDITED-new-bytes-with-exif');
  const clone = await cloneZipWithEdits(source, [{ path: editedPath, bytes: newBytes }]);

  const out = await JSZip.loadAsync(clone);
  // 5 untouched entries are byte-identical.
  let unchanged = 0;
  for (const [p, b] of Object.entries(entries)) {
    const got = await out.file(p)?.async('uint8array');
    assert.ok(got, `entry present: ${p}`);
    if (p === editedPath) {
      assert.ok(bytesEqual(got as Uint8Array, newBytes), 'edited entry overwritten');
    } else {
      assert.ok(bytesEqual(got as Uint8Array, b), `byte-identical: ${p}`);
      unchanged++;
    }
  }
  assert.equal(unchanged, 5);
  // Folders intact, including the empty folder.
  assert.ok(out.files['Batch/']?.dir, 'Batch/ folder kept');
  assert.ok(out.files['Batch/BlockA/']?.dir, 'Batch/BlockA/ folder kept');
  assert.ok(out.files['Batch/BlockA/Site1/']?.dir, 'nested folder kept');
  assert.ok(out.files['Batch/empty-folder/']?.dir, 'empty folder kept');
  const infos = await listZipEntries(clone);
  assert.ok(infos.some((i) => i.path === 'Batch/empty-folder/' && i.dir));
  assert.equal(infos.filter((i) => !i.dir).length, 6);

  const v = await verifyClone(source, clone, [editedPath]);
  assert.equal(v.ok, true, v.mismatches.join(', '));
  const viaRead = await readZipEntry(clone, editedPath);
  assert.ok(viaRead && bytesEqual(viaRead, newBytes));
});

test('zipClone: map edits and new nested path creation work', async () => {
  const zip = new JSZip();
  zip.file('a/one.jpg', enc('one'));
  const source = await zip.generateAsync({ type: 'uint8array' });
  const edits = new Map<string, Uint8Array>([['a/two.jpg', enc('two')]]);
  const clone = await cloneZipWithEdits(source, edits);
  const out = await JSZip.loadAsync(clone);
  assert.equal(dec(await out.file('a/one.jpg')!.async('uint8array')), 'one');
  assert.equal(dec(await out.file('a/two.jpg')!.async('uint8array')), 'two');
});
