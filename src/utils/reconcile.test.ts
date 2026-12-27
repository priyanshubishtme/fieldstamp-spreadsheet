import test from 'node:test';
import assert from 'node:assert/strict';
import {
  reconcile,
  norm,
  buildFinalFields,
  passthroughIfUntouched,
  hasNoUpdates,
  diffState,
  updatedFields,
} from './reconcile';
import type { FieldMap } from '../types';
import { bytesEqual } from './jpegMeta';

const before: FieldMap = {
  date: '12-03-2026',
  time: '09:14:22',
  latitude: '27.1234',
  longitude: '88.4567',
  accuracy: '5.089',
  elevation: '120.5',
  note: 'Gate 12',
};

test('reconcile: blank -> missing, equal -> matched, phone -> issue-preserved, differ -> update', () => {
  const excel: FieldMap = {
    date: '12-03-2026', // equal
    time: '09:14:22', // equal
    latitude: '', // blank
    longitude: '88.9999', // differs -> update
    accuracy: '5.089', // equal
    elevation: undefined, // absent -> missing
    note: 'Gate 12', // equal
  };
  const actions = reconcile(before, excel);
  assert.equal(actions.latitude, 'missing-in-excel');
  assert.equal(actions.elevation, 'missing-in-excel');
  assert.equal(actions.date, 'matched-unchanged');
  assert.equal(actions.time, 'matched-unchanged');
  assert.equal(actions.accuracy, 'matched-unchanged');
  assert.equal(actions.note, 'matched-unchanged');
  assert.equal(actions.longitude, 'update');

  // Phone-storage photo: differing field stays untouched.
  const phone = reconcile(before, { ...excel, longitude: '88.9999' }, { phoneStorage: true });
  assert.equal(phone.longitude, 'issue-preserved');

  // Unmatched row: issue-preserved.
  const unmatched = reconcile(before, { longitude: '88.9999' }, { unmatched: true });
  assert.equal(unmatched.longitude, 'issue-preserved');

  // Unparseable / no confident token: issue-preserved.
  const unparseable = reconcile(before, { elevation: 'n/a' }, { unparseable: { elevation: true } });
  assert.equal(unparseable.elevation, 'issue-preserved');
  const noToken = reconcile(before, { accuracy: '6.0000' }, { noConfidentToken: { accuracy: true } });
  assert.equal(noToken.accuracy, 'issue-preserved');
});

test('reconcile: 6.0 vs 6.0000 -> update and carries .w text string-exact', () => {
  const b: FieldMap = { ...before, accuracy: '6.0' };
  const e: FieldMap = { ...before, accuracy: '6.0000' };
  const actions = reconcile(b, e);
  assert.equal(actions.accuracy, 'update');
  assert.deepEqual(updatedFields(actions), ['accuracy']);
  const final = buildFinalFields(b, e, actions);
  assert.equal(final.accuracy, '6.0000');
  assert.notEqual(final.accuracy, '6');
  // 6.0 vs 6.0 is matched, never update.
  assert.equal(reconcile({ accuracy: '6.0' }, { accuracy: '6.0' }).accuracy, 'matched-unchanged');
});

test('reconcile: all-matched photo -> passthrough returns original reference, bytes identical', () => {
  const actions = reconcile(before, { ...before });
  assert.equal(hasNoUpdates(actions), true);
  const original = new Uint8Array([1, 2, 3, 4, 5, 255, 0, 9]);
  const out = passthroughIfUntouched(original, actions, false, false);
  assert.equal(out, original);
  assert.ok(bytesEqual(out, original));
  assert.equal(diffState(actions.date), 'unchanged');
  assert.equal(diffState(reconcile(before, {}).date), 'kept (blank)');
  assert.equal(diffState('issue-preserved'), 'kept');
  assert.equal(diffState('update'), 'updated');
});

test('norm strips marks, collapses whitespace, lowercases', () => {
  assert.equal(norm('  27° 59\' 12.3" N  '), '27 59 12.3 n');
  assert.equal(norm('±6.0000'), '6.0000');
  assert.equal(norm('Gate   12 '), 'gate 12');
  assert.equal(norm(undefined), '');
  // "ACC: 5.089 m" vs "5.089" are different strings, but mark-stripped coordinates compare equal.
  assert.equal(norm('27.1234°'), norm('27.1234'));
});
