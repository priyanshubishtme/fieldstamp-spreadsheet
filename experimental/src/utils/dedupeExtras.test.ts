import test from 'node:test';
import assert from 'node:assert/strict';
import { dedupeExtras, lineKey, splitRawText, extrasFromRaw } from './dedupeExtras';

test('dedupeExtras: Note:, -- Note: and · Note: collapse to one entry', () => {
  const out = dedupeExtras(['Note: gate code 1234', '-- Note: gate code 1234', '· Note: gate code 1234']);
  assert.equal(out.length, 1);
  assert.equal(out[0], 'Note: gate code 1234');
});

test('dedupeExtras: drops bare labels, noise fragments and keeps distinct extras', () => {
  const out = dedupeExtras([
    'Note:',
    'ACC:',
    '',
    '   ',
    '~',
    'Note: North gate open',
    'North gate open',
    'Note: North gate open',
    'Note: North gate open south side',
    'Photo: Fence line 3',
    'Photo: Fence line 3',
    '· Photo: Fence line 3',
  ]);
  // "North gate open" is a fragment of the longer line (same note label) -> dropped.
  assert.deepEqual(out, ['Note: North gate open south side', 'Photo: Fence line 3']);
});

test('dedupeExtras: lineKey canonicalizes bullets and labels', () => {
  assert.equal(lineKey('-- Note: Gate 12'), 'note: gate 12');
  assert.equal(lineKey('· Note: Gate 12'), 'note: gate 12');
  assert.equal(lineKey('• note - Gate 12'), 'note: gate 12');
  assert.equal(lineKey('Lat - 27.5'), 'lat: 27.5');
  assert.equal(splitRawText('a\n\n b \nc').length, 3);
});

test('dedupeExtras: extrasFromRaw removes field lines and keeps the rest', () => {
  const raw = [
    'Date: 12-03-2026',
    'Time: 09:14:22',
    'ACC: 5.089 m',
    'Elev: 120.5 m',
    'Note: Gate 12',
    'Photo: Fence line 3',
  ].join('\n');
  const extras = extrasFromRaw(raw, ['Date: 12-03-2026', 'ACC: 5.089 m', 'Note: Gate 12']);
  // Field-labeled lines are removed; the surviving extra stays.
  assert.deepEqual(
    extras.some((e) => e.startsWith('Photo:')),
    true,
  );
  assert.equal(
    extras.some((e) => /^ACC:/i.test(e)),
    false,
  );
});
