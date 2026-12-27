import test from 'node:test';
import assert from 'node:assert/strict';
import { expandToCard, cardFromWords, normalizeBox, unionBoxes, sideOfBox, clampBox } from './boxExpand';
import type { OcrWord } from '../types';

function w(text: string, x: number, y: number, width: number, h = 0.025): OcrWord {
  return { text, box: { x, y, w: width, h }, conf: 0.95 };
}

const leftWords: OcrWord[] = [
  w('Date:', 0.04, 0.70, 0.05),
  w('12-03-2026', 0.10, 0.70, 0.12),
  w('Lat:', 0.04, 0.73, 0.04),
  w('27.1234', 0.10, 0.73, 0.10),
  w('ACC:', 0.04, 0.76, 0.05),
  w('5.089', 0.10, 0.76, 0.08),
  w('m', 0.185, 0.76, 0.012),
  w('Note:', 0.04, 0.79, 0.05),
  w('Gate', 0.10, 0.79, 0.06),
  w('12', 0.165, 0.79, 0.03),
];

const rightWords: OcrWord[] = [
  w('Date:', 0.55, 0.70, 0.05),
  w('12-03-2026', 0.61, 0.70, 0.12),
  w('ACC:', 0.55, 0.76, 0.05),
  w('8.5', 0.61, 0.76, 0.06),
];

test('boxExpand: expands a value token to the left card boundary', () => {
  const valueBox = { x: 0.10, y: 0.76, w: 0.08, h: 0.025 };
  const card = expandToCard(valueBox, [...leftWords, ...rightWords], 'left');
  // Covers every left-card word.
  for (const word of leftWords) {
    assert.ok(card.x <= word.box.x + 1e-6, `left edge covers ${word.text}`);
    assert.ok(card.x + card.w >= word.box.x + word.box.w - 1e-6, `right edge covers ${word.text}`);
    assert.ok(card.y <= word.box.y + 1e-6, `top edge covers ${word.text}`);
    assert.ok(card.y + card.h >= word.box.y + word.box.h - 1e-6, `bottom edge covers ${word.text}`);
  }
  // Does not cross the half boundary or swallow the right card.
  assert.ok(card.x + card.w <= 0.5 + 1e-6);
  assert.ok(card.h < 0.2);
  assert.equal(sideOfBox(card), 'left');
});

test('boxExpand: right card expands independently and is clamped right of 0.5', () => {
  const valueBox = { x: 0.61, y: 0.76, w: 0.06, h: 0.025 };
  const card = expandToCard(valueBox, [...leftWords, ...rightWords], 'right');
  assert.ok(card.x >= 0.5 - 1e-6);
  assert.ok(card.y <= 0.70 + 1e-6);
  assert.ok(card.y + card.h >= 0.76 + 0.025 - 1e-6);
  assert.ok(card.x + card.w < 0.8);
});

test('boxExpand: cardFromWords groups the primary card on a side', () => {
  const card = cardFromWords([...leftWords, ...rightWords], 'left');
  assert.ok(card);
  assert.ok(card!.box.x + card!.box.w <= 0.5);
  assert.ok(card!.words.length === leftWords.length);
});

test('boxExpand: normalizeBox handles reversed drags and clamping', () => {
  const b = normalizeBox({ x: 0.8, y: 0.9, w: -0.2, h: -0.3 });
  assert.ok(Math.abs(b.x - 0.6) < 1e-9);
  assert.ok(Math.abs(b.y - 0.6) < 1e-9);
  assert.ok(Math.abs(b.w - 0.2) < 1e-9);
  assert.ok(Math.abs(b.h - 0.3) < 1e-9);
  assert.deepEqual(unionBoxes([]), { x: 0, y: 0, w: 0, h: 0 });
  assert.deepEqual(clampBox({ x: -1, y: -1, w: 5, h: 5 }), { x: 0, y: 0, w: 1, h: 1 });
});
