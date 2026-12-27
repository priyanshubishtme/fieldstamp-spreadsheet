import test from 'node:test';
import assert from 'node:assert/strict';
import {
  matchPhoto,
  matchAll,
  proposeOutputName,
  proposeOutputPath,
  similarity,
  stemOf,
  baseName,
  levenshtein,
} from './match';
import type { ExcelRecord } from './xlsxParse';

function rec(over: Partial<ExcelRecord>): ExcelRecord {
  return {
    rowIndex: 0,
    keepOriginal: false,
    fields: {},
    raw: {},
    display: {},
    ...over,
  };
}

test('match: exact filename, stem, output name, record_id, fuzzy, block+site+activity', () => {
  const exact = matchPhoto('Survey/FS-0001_ACC.jpg', [rec({ rowIndex: 1, sourceFilename: 'FS-0001_ACC.jpg' })]);
  assert.equal(exact.type, 'filename');
  assert.equal(exact.record?.rowIndex, 1);

  const stem = matchPhoto('FS-0001_ACC.jpg', [rec({ rowIndex: 2, sourceFilename: 'inbox/FS-0001_ACC' })]);
  assert.equal(stem.type, 'stem');
  assert.equal(stem.record?.rowIndex, 2);

  const output = matchPhoto('FS-0001.jpg', [rec({ rowIndex: 3, sourceFilename: 'FS-0001_stamped.jpg' })]);
  assert.equal(output.type, 'output-name');
  assert.equal(proposeOutputName('FS-0001.jpg'), 'FS-0001_stamped.jpg');
  assert.equal(proposeOutputPath('a/b/FS-0001.jpg'), 'a/b/FS-0001_stamped.jpg');

  const rid = matchPhoto('IMG_REC-003_survey.jpg', [rec({ rowIndex: 4, recordId: 'REC-003' })]);
  assert.equal(rid.type, 'record-id');
  assert.equal(rid.record?.rowIndex, 4);

  const fuzzy = matchPhoto('FS-0004_double-transparent.jpg', [
    rec({ rowIndex: 5, sourceFilename: 'FS-0004_double_transparent.jpg' }),
  ]);
  assert.equal(fuzzy.type, 'fuzzy-filename');
  assert.equal(fuzzy.record?.rowIndex, 5);

  const bsa = matchPhoto(
    { filename: 'unknown.jpg', block: 'BlockA', site: 'Site2', activity: 'Act1' },
    [
      rec({ rowIndex: 6, block: 'BlockA', site: 'Site2', activity: 'Act1' }),
      rec({ rowIndex: 7, block: 'BlockA', site: 'Site2', activity: 'Act2' }),
      rec({ rowIndex: 8, block: 'BlockB', site: 'Site2', activity: 'Act1' }),
    ],
  );
  assert.equal(bsa.type, 'block-site-activity');
  assert.equal(bsa.record?.rowIndex, 6);

  assert.equal(similarity('a.jpg', 'a.jpg'), 1);
  assert.equal(levenshtein('kitten', 'sitting'), 3);
  assert.equal(stemOf('dir/Foo.JPG'), 'Foo');
  assert.equal(baseName('dir\\Foo.JPG'), 'Foo.JPG');
});

test('match: ambiguous tie resolves to unmatched', () => {
  // Duplicate exact filenames.
  const tie1 = matchPhoto('FS-0001.jpg', [
    rec({ rowIndex: 1, sourceFilename: 'FS-0001.jpg' }),
    rec({ rowIndex: 2, sourceFilename: 'FS-0001.jpg' }),
  ]);
  assert.equal(tie1.record, null);
  assert.equal(tie1.type, 'none');
  assert.match(tie1.reason ?? '', /ambiguous/);

  // Ambiguous fuzzy tie: two different candidates with equal similarity.
  const tie2 = matchPhoto('FS-0004_double_abcde.jpg', [
    rec({ rowIndex: 3, sourceFilename: 'FS-0004_double_abcdx.jpg' }),
    rec({ rowIndex: 4, sourceFilename: 'FS-0004_double_abcdy.jpg' }),
  ]);
  assert.equal(tie2.record, null);
  assert.match(tie2.reason ?? '', /ambiguous/);

  // Ambiguous block + site + activity.
  const tie3 = matchPhoto({ filename: 'x.jpg', block: 'BlockA', site: 'Site1', activity: 'Act1' }, [
    rec({ rowIndex: 5, block: 'BlockA', site: 'Site1', activity: 'Act1' }),
    rec({ rowIndex: 6, block: 'BlockA', site: 'Site1', activity: 'Act1' }),
  ]);
  assert.equal(tie3.record, null);
  assert.equal(tie3.candidates, 2);

  // Two photos cannot claim the same row.
  const all = matchAll(['a.jpg', 'b.jpg'], [rec({ rowIndex: 9, sourceFilename: 'a.jpg' })]);
  assert.equal(all.matches[0].result.record?.rowIndex, 9);
  assert.equal(all.matches[1].result.record, null);
  assert.equal(all.unmatchedRows.length, 0);
  assert.equal(all.unmatchedPhotos.length, 1);
});
