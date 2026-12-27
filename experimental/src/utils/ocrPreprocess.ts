// OCR preprocessing: crop, 2x upscale below 900px wide, grayscale, conditional invert,
// contrast stretch to full range. Pure pixel math on ImageData-shaped objects.

export interface RawImage {
  width: number;
  height: number;
  /** RGBA, 4 bytes per pixel. */
  data: Uint8ClampedArray;
}

export interface PreprocessResult {
  image: RawImage;
  scale: number;
  inverted: boolean;
  mean: number;
  range: number;
  min: number;
  max: number;
}

export interface RectPx {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function createImage(width: number, height: number, fill = 0): RawImage {
  const data = new Uint8ClampedArray(width * height * 4);
  if (fill !== 0) {
    for (let i = 0; i < data.length; i++) data[i] = fill;
  }
  return { width, height, data };
}

/** Copy a pixel rectangle (clamped to image bounds). */
export function cropImage(img: RawImage, rect: RectPx): RawImage {
  const x0 = Math.max(0, Math.floor(rect.x));
  const y0 = Math.max(0, Math.floor(rect.y));
  const x1 = Math.min(img.width, Math.ceil(rect.x + rect.w));
  const y1 = Math.min(img.height, Math.ceil(rect.y + rect.h));
  const w = Math.max(0, x1 - x0);
  const h = Math.max(0, y1 - y0);
  const out = createImage(w, h, 255);
  for (let y = 0; y < h; y++) {
    const srcOff = ((y0 + y) * img.width + x0) * 4;
    const dstOff = y * w * 4;
    out.data.set(img.data.subarray(srcOff, srcOff + w * 4), dstOff);
  }
  return out;
}

/** Luminance 0..255 from RGBA bytes. */
export function luminance(r: number, g: number, b: number): number {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

export function toGrayscale(img: RawImage): RawImage {
  const out = createImage(img.width, img.height, 255);
  const n = img.width * img.height;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const g = Math.round(luminance(img.data[o], img.data[o + 1], img.data[o + 2]));
    out.data[o] = g;
    out.data[o + 1] = g;
    out.data[o + 2] = g;
    out.data[o + 3] = 255;
  }
  return out;
}

export function invertImage(img: RawImage): RawImage {
  const out = createImage(img.width, img.height, 255);
  const n = img.width * img.height;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    out.data[o] = 255 - img.data[o];
    out.data[o + 1] = 255 - img.data[o + 1];
    out.data[o + 2] = 255 - img.data[o + 2];
    out.data[o + 3] = 255;
  }
  return out;
}

/** Bilinear 2x upscale of a grayscale/RGBA image. */
export function upscale2x(img: RawImage): RawImage {
  const w = img.width;
  const h = img.height;
  const nw = w * 2;
  const nh = h * 2;
  const out = createImage(nw, nh, 255);
  if (w === 0 || h === 0) return out;
  for (let y = 0; y < nh; y++) {
    const sy = (y + 0.5) / 2 - 0.5;
    const y0 = Math.max(0, Math.min(h - 1, Math.floor(sy)));
    const y1 = Math.max(0, Math.min(h - 1, y0 + 1));
    const fy = Math.max(0, Math.min(1, sy - Math.floor(sy)));
    for (let x = 0; x < nw; x++) {
      const sx = (x + 0.5) / 2 - 0.5;
      const x0 = Math.max(0, Math.min(w - 1, Math.floor(sx)));
      const x1 = Math.max(0, Math.min(w - 1, x0 + 1));
      const fx = Math.max(0, Math.min(1, sx - Math.floor(sx)));
      const i00 = (y0 * w + x0) * 4;
      const i10 = (y0 * w + x1) * 4;
      const i01 = (y1 * w + x0) * 4;
      const i11 = (y1 * w + x1) * 4;
      const o = (y * nw + x) * 4;
      for (let c = 0; c < 3; c++) {
        const top = img.data[i00 + c] * (1 - fx) + img.data[i10 + c] * fx;
        const bot = img.data[i01 + c] * (1 - fx) + img.data[i11 + c] * fx;
        out.data[o + c] = Math.round(top * (1 - fy) + bot * fy);
      }
      out.data[o + 3] = 255;
    }
  }
  return out;
}

/** Bilinear downscale so the image width is at most maxWidth (no-op when already small). */
export function downscaleToWidth(img: RawImage, maxWidth: number): RawImage {
  const w = img.width;
  const h = img.height;
  if (w <= 0 || h <= 0 || maxWidth <= 0 || w <= maxWidth) return img;
  const nw = Math.max(1, Math.round(maxWidth));
  const nh = Math.max(1, Math.round((h * nw) / w));
  const out = createImage(nw, nh, 255);
  const fx = w / nw;
  const fy = h / nh;
  for (let y = 0; y < nh; y++) {
    const sy = (y + 0.5) * fy - 0.5;
    const y0 = Math.max(0, Math.min(h - 1, Math.floor(sy)));
    const y1 = Math.max(0, Math.min(h - 1, y0 + 1));
    const wy = Math.max(0, Math.min(1, sy - Math.floor(sy)));
    for (let x = 0; x < nw; x++) {
      const sx = (x + 0.5) * fx - 0.5;
      const x0 = Math.max(0, Math.min(w - 1, Math.floor(sx)));
      const x1 = Math.max(0, Math.min(w - 1, x0 + 1));
      const wx = Math.max(0, Math.min(1, sx - Math.floor(sx)));
      const i00 = (y0 * w + x0) * 4;
      const i10 = (y0 * w + x1) * 4;
      const i01 = (y1 * w + x0) * 4;
      const i11 = (y1 * w + x1) * 4;
      const o = (y * nw + x) * 4;
      for (let c = 0; c < 3; c++) {
        const top = img.data[i00 + c] * (1 - wx) + img.data[i10 + c] * wx;
        const bot = img.data[i01 + c] * (1 - wx) + img.data[i11 + c] * wx;
        out.data[o + c] = Math.round(top * (1 - wy) + bot * wy);
      }
      out.data[o + 3] = 255;
    }
  }
  return out;
}

/** Bilinear resize to an exact width (both up and down), keeping aspect ratio. */
export function resizeToWidth(img: RawImage, targetWidth: number): RawImage {
  const w = img.width;
  const h = img.height;
  const nw = Math.max(1, Math.round(targetWidth));
  if (w <= 0 || h <= 0 || nw === w) return img;
  const nh = Math.max(1, Math.round((h * nw) / w));
  const out = createImage(nw, nh, 255);
  const fx = w / nw;
  const fy = h / nh;
  for (let y = 0; y < nh; y++) {
    const sy = (y + 0.5) * fy - 0.5;
    const y0 = Math.max(0, Math.min(h - 1, Math.floor(sy)));
    const y1 = Math.max(0, Math.min(h - 1, y0 + 1));
    const wy = Math.max(0, Math.min(1, sy - Math.floor(sy)));
    for (let x = 0; x < nw; x++) {
      const sx = (x + 0.5) * fx - 0.5;
      const x0 = Math.max(0, Math.min(w - 1, Math.floor(sx)));
      const x1 = Math.max(0, Math.min(w - 1, x0 + 1));
      const wx = Math.max(0, Math.min(1, sx - Math.floor(sx)));
      const i00 = (y0 * w + x0) * 4;
      const i10 = (y0 * w + x1) * 4;
      const i01 = (y1 * w + x0) * 4;
      const i11 = (y1 * w + x1) * 4;
      const o = (y * nw + x) * 4;
      for (let c = 0; c < 3; c++) {
        const top = img.data[i00 + c] * (1 - wx) + img.data[i10 + c] * wx;
        const bot = img.data[i01 + c] * (1 - wx) + img.data[i11 + c] * wx;
        out.data[o + c] = Math.round(top * (1 - wy) + bot * wy);
      }
      out.data[o + 3] = 255;
    }
  }
  return out;
}

export interface Stats {
  mean: number;
  min: number;
  max: number;
  range: number;
}

/** Luminance statistics over the whole image. */
export function imageStats(img: RawImage): Stats {
  const n = img.width * img.height;
  if (n === 0) return { mean: 0, min: 0, max: 0, range: 0 };
  let sum = 0;
  let min = 255;
  let max = 0;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const l = img.data[o]; // grayscale expected; for color use luminance
    sum += l;
    if (l < min) min = l;
    if (l > max) max = l;
  }
  const mean = sum / n;
  return { mean, min, max, range: max - min };
}

/** Stretch the luminance range to 0..255. */
export function contrastStretch(img: RawImage): RawImage {
  const stats = imageStats(img);
  const out = createImage(img.width, img.height, 255);
  const n = img.width * img.height;
  const range = stats.range;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    let v = img.data[o];
    if (range > 0) v = ((v - stats.min) / range) * 255;
    v = Math.max(0, Math.min(255, Math.round(v)));
    out.data[o] = v;
    out.data[o + 1] = v;
    out.data[o + 2] = v;
    out.data[o + 3] = 255;
  }
  return out;
}

export const INVERT_MEAN_THRESHOLD = 96;
export const INVERT_RANGE_THRESHOLD = 40;
export const UPSCALE_WIDTH_THRESHOLD = 900;

/**
 * Full preprocessing chain used before tesseract.
 * Order: 2x upscale (if region width < 900) -> grayscale -> conditional invert -> contrast stretch.
 */
export function preprocessRegion(
  img: RawImage,
  opts: { upscaleBelowWidth?: number; skipUpscale?: boolean } = {},
): PreprocessResult {
  const threshold = opts.upscaleBelowWidth ?? UPSCALE_WIDTH_THRESHOLD;
  let scale = 1;
  let work = img;
  if (!opts.skipUpscale && img.width > 0 && img.width < threshold) {
    work = upscale2x(work);
    scale = 2;
  }
  work = toGrayscale(work);
  const stats = imageStats(work);
  let inverted = false;
  if (stats.mean < INVERT_MEAN_THRESHOLD && stats.range > INVERT_RANGE_THRESHOLD) {
    work = invertImage(work);
    inverted = true;
  }
  const stretched = contrastStretch(work);
  return {
    image: stretched,
    scale,
    inverted,
    mean: stats.mean,
    range: stats.range,
    min: stats.min,
    max: stats.max,
  };
}

/** Map a pixel box in a preprocessed crop back to normalized full-image coordinates. */
export function mapBoxToFullImage(
  pxBox: { x0: number; y0: number; x1: number; y1: number },
  crop: RectPx,
  fullWidth: number,
  fullHeight: number,
  scale: number,
): { x: number; y: number; w: number; h: number } {
  const s = scale > 0 ? scale : 1;
  const x = (crop.x + pxBox.x0 / s) / fullWidth;
  const y = (crop.y + pxBox.y0 / s) / fullHeight;
  const x2 = (crop.x + pxBox.x1 / s) / fullWidth;
  const y2 = (crop.y + pxBox.y1 / s) / fullHeight;
  return {
    x: Math.max(0, Math.min(1, x)),
    y: Math.max(0, Math.min(1, y)),
    w: Math.max(0, Math.min(1, x2 - x)),
    h: Math.max(0, Math.min(1, y2 - y)),
  };
}
