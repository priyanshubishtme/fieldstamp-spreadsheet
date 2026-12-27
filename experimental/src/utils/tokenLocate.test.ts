import test from 'node:test';
import assert from 'node:assert/strict';
import { locateValue, extractFieldsFromWords, groupWordLines, wordsToLines } from './tokenLocate';
import type { Box, OcrWord } from '../types';

function w(text: string, x: number, y: number, width: number, h = 0.03, conf = 0.96): OcrWord {
  return { text, box: { x, y, w: width, h }, conf };
}

function near(a: number, b: number, eps = 0.004): boolean {
  return Math.abs(a - b) <= eps;
}

test('tokenLocate: "ACC: 5.089 m" yields the 5.089 box only (no label, no unit)', () => {
  const words = [w('ACC:', 0.1, 0.8, 0.06), w('5.089', 0.17, 0.8, 0.07), w('m', 0.245, 0.8, 0.012)];
  const m = locateValue(words, 'accuracy');
  assert.ok(m);
  assert.equal(m!.text, '5.089');
  assert.equal(m!.labeled, true);
  const box: Box = m!.box;
  // Exact box of the 5.089 word.
  assert.ok(near(box.x, 0.17));
  assert.ok(near(box.w, 0.07));
  assert.ok(near(box.y, 0.8));
  assert.ok(near(box.h, 0.03));
  assert.ok(box.x >= 0.17 - 1e-6, 'label is excluded');
  assert.ok(box.x + box.w <= 0.24 + 1e-6, 'trailing unit "m" is excluded');
  assert.ok(!m!.text.includes('ACC'));
  assert.ok(!m!.text.includes('m'));
});

test('tokenLocate: elevation, latitude, longitude exclude labels and units', () => {
  const elev = locateValue([w('Elev:', 0.1, 0.84, 0.07), w('120.5', 0.18, 0.84, 0.08), w('m', 0.265, 0.84, 0.012)], 'elevation');
  assert.ok(elev);
  assert.equal(elev!.text, '120.5');
  assert.ok(near(elev!.box.x, 0.18));
  assert.ok(near(elev!.box.w, 0.08));

  const lat = locateValue([w('Lat:', 0.1, 0.74, 0.05), w('27.1234', 0.16, 0.74, 0.1)], 'latitude');
  assert.ok(lat);
  assert.equal(lat!.text, '27.1234');
  assert.ok(near(lat!.box.x, 0.16));

  const lng = locateValue([w('Long:', 0.1, 0.76, 0.07), w('88.4567', 0.18, 0.76, 0.1)], 'longitude');
  assert.ok(lng);
  assert.equal(lng!.text, '88.4567');
  assert.ok(near(lng!.box.x, 0.18));
});

test('tokenLocate: extracts all seven fields with exact flag', () => {
  const lines: [string, string, number][] = [
    ['Date:', '12-03-2026', 0.72],
    ['Time:', '09:14:22', 0.75],
    ['Lat:', '27.1234', 0.78],
    ['Long:', '88.4567', 0.81],
    ['ACC:', '5.089', 0.84],
    ['Elev:', '120.5', 0.87],
    ['Note:', 'Gate 12', 0.9],
  ];
  const words: OcrWord[] = [];
  for (const [label, value, y] of lines) {
    words.push(w(label, 0.04, y, 0.06));
    words.push(w(value, 0.11, y, 0.12));
    if (label === 'ACC:' || label === 'Elev:') words.push(w('m', 0.235, y, 0.012));
  }
  const res = extractFieldsFromWords(words);
  assert.equal(res.fields.date, '12-03-2026');
  assert.equal(res.fields.time, '09:14:22');
  assert.equal(res.fields.latitude, '27.1234');
  assert.equal(res.fields.longitude, '88.4567');
  assert.equal(res.fields.accuracy, '5.089');
  assert.equal(res.fields.elevation, '120.5');
  assert.equal(res.fields.note, 'Gate 12');
  assert.equal(res.exact, true);
  assert.equal(res.missing.length, 0);
  assert.equal(groupWordLines(words).length, 7);
  assert.equal(wordsToLines(words).length, 7);
});

test('tokenLocate: never returns a bare label as a value', () => {
  const words = [w('GPS', 0.1, 0.8, 0.04), w('Note:', 0.1, 0.86, 0.06)];
  const m = locateValue(words, 'note');
  assert.equal(m, null);
});
