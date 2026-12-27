import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createImage,
  cropImage,
  toGrayscale,
  invertImage,
  upscale2x,
  contrastStretch,
  preprocessRegion,
  imageStats,
  mapBoxToFullImage,
  luminance,
  downscaleToWidth,
  resizeToWidth,
} from './ocrPreprocess';

function fillRect(img: ReturnType<typeof createImage>, x0: number, y0: number, w: number, h: number, r: number, g = r, b = r) {
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      const o = (y * img.width + x) * 4;
      img.data[o] = r;
      img.data[o + 1] = g;
      img.data[o + 2] = b;
      img.data[o + 3] = 255;
    }
  }
}

test('ocrPreprocess: dark card with bright text is upscaled 2x, inverted, stretched to full range', () => {
  const img = createImage(100, 50, 255);
  fillRect(img, 0, 0, 100, 50, 30);
  fillRect(img, 10, 10, 30, 10, 220);
  const res = preprocessRegion(img);
  assert.equal(res.scale, 2);
  assert.equal(res.image.width, 200);
  assert.equal(res.image.height, 100);
  assert.equal(res.inverted, true);
  assert.ok(res.mean < 96);
  assert.ok(res.range > 40);
  const stats = imageStats(res.image);
  assert.equal(stats.min, 0);
  assert.equal(stats.max, 255);
  // Background became bright (inverted), text became dark.
  const bg = res.image.data[(2 * 200 + 2) * 4];
  const ink = res.image.data[(24 * 200 + 40) * 4];
  assert.ok(bg > 240, `bg after invert should be bright, got ${bg}`);
  assert.ok(ink < 20, `ink after invert should be dark, got ${ink}`);
});

test('ocrPreprocess: light card with dark text is not inverted and gets 2x upscale', () => {
  const img = createImage(80, 40, 255);
  fillRect(img, 0, 0, 80, 40, 210);
  fillRect(img, 10, 10, 20, 8, 40);
  const res = preprocessRegion(img);
  assert.equal(res.inverted, false);
  assert.equal(res.scale, 2);
  assert.equal(res.image.width, 160);
  const bg = res.image.data[(2 * 160 + 2) * 4];
  const ink = res.image.data[(24 * 160 + 40) * 4];
  assert.ok(bg > 240, `bg stays bright, got ${bg}`);
  assert.ok(ink < 20, `ink stays dark, got ${ink}`);
});

test('ocrPreprocess: wide region is not upscaled', () => {
  const img = createImage(1000, 40, 255);
  fillRect(img, 0, 0, 1000, 40, 200);
  const res = preprocessRegion(img);
  assert.equal(res.scale, 1);
  assert.equal(res.image.width, 1000);
});

test('ocrPreprocess: crop, grayscale, invert, contrast helpers', () => {
  const img = createImage(10, 10, 255);
  fillRect(img, 0, 0, 10, 10, 100, 150, 200);
  const crop = cropImage(img, { x: 2, y: 2, w: 5, h: 4 });
  assert.equal(crop.width, 5);
  assert.equal(crop.height, 4);
  assert.equal(crop.data[0], 100);
  const gray = toGrayscale(crop);
  assert.equal(gray.data[0], Math.round(luminance(100, 150, 200)));
  const inv = invertImage(gray);
  assert.equal(inv.data[0], 255 - gray.data[0]);
  // Uniform image: contrast stretch stays neutral, range 0.
  const flat = createImage(10, 10, 255);
  fillRect(flat, 0, 0, 10, 10, 128);
  const stretched = contrastStretch(flat);
  assert.equal(stretched.data[0], 128);
  assert.equal(imageStats(flat).range, 0);
  // upscale2x doubles dimensions and keeps values.
  const up = upscale2x(flat);
  assert.equal(up.width, 20);
  assert.equal(up.height, 20);
  assert.equal(up.data[0], 128);
});

test('ocrPreprocess: downscaleToWidth caps width, keeps aspect and colors; small images are unchanged', () => {
  const img = createImage(400, 200, 255);
  fillRect(img, 0, 0, 400, 200, 100);
  fillRect(img, 0, 0, 40, 40, 220);
  const small = downscaleToWidth(img, 800);
  assert.equal(small, img, 'no-op when the image is already narrow');
  const down = downscaleToWidth(img, 100);
  assert.equal(down.width, 100);
  assert.equal(down.height, 50);
  const corner = down.data[(2 * 100 + 2) * 4];
  const bg = down.data[(40 * 100 + 80) * 4];
  assert.ok(corner > 180, `bright corner survives, got ${corner}`);
  assert.ok(bg < 140, `dark area survives, got ${bg}`);
});

test('ocrPreprocess: resizeToWidth scales up and down to an exact width and keeps colors', () => {
  const img = createImage(100, 50, 255);
  fillRect(img, 0, 0, 100, 50, 40);
  fillRect(img, 0, 0, 20, 20, 230);
  const up = resizeToWidth(img, 250);
  assert.equal(up.width, 250);
  assert.equal(up.height, 125);
  assert.ok(up.data[(2 * 250 + 2) * 4] > 200, 'bright corner survives upscale');
  const down = resizeToWidth(img, 50);
  assert.equal(down.width, 50);
  assert.equal(down.height, 25);
  assert.ok(down.data[(20 * 50 + 40) * 4] < 70, 'dark area survives downscale');
  assert.equal(resizeToWidth(img, 100), img, 'no-op when the width already matches');
});

test('ocrPreprocess: mapBoxToFullImage maps crop pixel boxes back to normalized full-image coords', () => {
  const box = mapBoxToFullImage({ x0: 100, y0: 50, x1: 300, y1: 150 }, { x: 0, y: 550, w: 800, h: 450 }, 1600, 1200, 2);
  assert.ok(Math.abs(box.x - 50 / 1600) < 1e-9);
  assert.ok(Math.abs(box.y - 575 / 1200) < 1e-9);
  assert.ok(Math.abs(box.w - 100 / 1600) < 1e-9);
  assert.ok(Math.abs(box.h - 50 / 1200) < 1e-9);
});
