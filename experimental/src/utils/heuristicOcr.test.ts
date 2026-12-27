import test from 'node:test';
import assert from 'node:assert/strict';
import { heuristicDetect, analyzeHalf, sampleBoxColors } from './heuristicOcr';
import { createImage, imageStats } from './ocrPreprocess';

function fillRect(img: ReturnType<typeof createImage>, x0: number, y0: number, w: number, h: number, v: number) {
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      const o = (y * img.width + x) * 4;
      img.data[o] = v;
      img.data[o + 1] = v;
      img.data[o + 2] = v;
      img.data[o + 3] = 255;
    }
  }
}

test('heuristicOcr: detects a bright text block in the bottom-left and nothing on the right', () => {
  const img = createImage(200, 200, 255);
  fillRect(img, 0, 0, 200, 200, 30);
  // Two "text" bars on the left card.
  fillRect(img, 20, 160, 60, 6, 235);
  fillRect(img, 20, 172, 45, 6, 235);

  const clusters = heuristicDetect(img);
  assert.equal(clusters.length, 1);
  const c = clusters[0];
  assert.equal(c.side, 'left');
  assert.equal(c.engine, 'heuristic');
  assert.equal(c.exact, false);
  assert.ok(c.box.x >= 0 && c.box.x + c.box.w <= 0.52);
  assert.ok(c.box.y >= 0.55 - 0.01, 'box is in the bottom 45% band');
  assert.ok(c.box.h > 0.05);
  assert.ok(c.box.w > 0.25);

  const right = analyzeHalf(img, 'right');
  assert.equal(right, null);
});

test('heuristicOcr: blank half yields no cluster; colors are sampled', () => {
  const img = createImage(120, 120, 255);
  fillRect(img, 0, 0, 120, 120, 20);
  assert.equal(heuristicDetect(img).length, 0);

  fillRect(img, 70, 100, 40, 8, 250);
  const cols = sampleBoxColors(img, { x: 60 / 120, y: 96 / 120, w: 50 / 120, h: 14 / 120 });
  assert.ok(cols.textColor[0] > 150, `text color bright, got ${cols.textColor}`);
  assert.ok(cols.background[0] < 80, `background dark, got ${cols.background}`);
  assert.ok(imageStats(img).range > 0);
});
