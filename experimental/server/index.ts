// FieldStamp Turbo (Experimental) API server.
// The Gemini key stays server-side. No key is ever returned in a response body.
//
// Cost control for AI OCR:
//  - POST /api/gemini/ocr/batch sends up to 8 watermark bands in ONE model call.
//  - Bands are downscaled to 640px wide, JPEG q74, low media resolution.
//  - Identical bands are cached server-side by sha1 so repeats cost zero calls.
//
// OCR modes (env OCR_MODE):
//  - api (default): Gemini API routes only.
//  - gpu: POST /api/gpu/ocr/batch sends each band to an OpenAI-compatible vLLM
//    endpoint (GPU_BASE_URL, GPU_MODEL, optional GPU_API_KEY). If that fails,
//    the route falls back to Gemini API when GEMINI_API_KEY is set.
import express from 'express';
import sharp from 'sharp';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Load .env when available (Node 20.12+ has process.loadEnvFile).
try {
  const loadEnvFile = (process as unknown as { loadEnvFile?: (p?: string) => void }).loadEnvFile;
  if (loadEnvFile) loadEnvFile();
} catch {
  // .env is optional.
}

// Dedicated variable so a platform-injected PORT does not collide with this API.
const PORT = Number(process.env.FIELDSTAMP_TURBO_PORT ?? 8790);
const AI_MODEL = 'gemini-2.5-flash-lite';
const BATCH_MAX = 8;

const app = express();
app.use(express.json({ limit: '25mb' }));

function aiConfigured(): boolean {
  return Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0);
}

function gpuConfigured(): boolean {
  return Boolean(process.env.GPU_BASE_URL && process.env.GPU_BASE_URL.trim().length > 0);
}

/** Active OCR mode. API is the default; set OCR_MODE=gpu to try the vLLM endpoint first. */
function ocrMode(): 'api' | 'gpu' {
  return (process.env.OCR_MODE ?? 'api').trim().toLowerCase() === 'gpu' ? 'gpu' : 'api';
}

function gpuModel(): string {
  return (process.env.GPU_MODEL ?? '').trim() || 'Qwen/Qwen2.5-VL-7B-Instruct';
}

function gpuTimeoutMs(): number {
  const n = Number(process.env.GPU_TIMEOUT_MS ?? 60000);
  return Number.isFinite(n) && n > 0 ? n : 60000;
}

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    aiConfigured: aiConfigured(),
    gpuConfigured: gpuConfigured(),
    ocrMode: ocrMode(),
    gpuModel: gpuModel(),
    turbo: true,
    batchMax: BATCH_MAX,
    batchCache: aiCache.size,
  });
});

// Response schema for the watermark cluster extraction.
const CLUSTER_SCHEMA = {
  type: 'object',
  properties: {
    clusters: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          side: { type: 'string', enum: ['left', 'right'] },
          box_2d: {
            type: 'array',
            items: { type: 'number' },
            description: 'Normalized [x, y, w, h] of the watermark card, each 0..1',
          },
          date: { type: 'string' },
          time: { type: 'string' },
          latitude: { type: 'string' },
          longitude: { type: 'string' },
          accuracy: { type: 'string' },
          elevation: { type: 'string' },
          note: { type: 'string' },
          locationText: { type: 'string' },
          rawText: { type: 'string' },
          backgroundStyle: { type: 'string', enum: ['transparent', 'semi-transparent', 'solid'] },
          textColor: { type: 'string' },
        },
        required: ['side', 'box_2d', 'rawText'],
      },
    },
  },
  required: ['clusters'],
};

const BATCH_SCHEMA = {
  type: 'object',
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          index: { type: 'number', description: '1-based image number' },
          clusters: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                side: { type: 'string', enum: ['left', 'right'] },
                box_2d: { type: 'array', items: { type: 'number' } },
                date: { type: 'string' },
                time: { type: 'string' },
                latitude: { type: 'string' },
                longitude: { type: 'string' },
                accuracy: { type: 'string' },
                elevation: { type: 'string' },
                note: { type: 'string' },
                locationText: { type: 'string' },
                rawText: { type: 'string' },
                backgroundStyle: { type: 'string', enum: ['transparent', 'semi-transparent', 'solid'] },
                textColor: { type: 'string' },
              },
              required: ['side', 'box_2d', 'rawText'],
            },
          },
        },
        required: ['index', 'clusters'],
      },
    },
  },
  required: ['results'],
};

// Gemini uses upper-case schema types on some SDK paths; provide an uppercase copy for the fallback.
const upperSchema = (schema: unknown) =>
  JSON.parse(
    JSON.stringify(schema).replace(
      /"type":"(object|array|string|number|integer|boolean)"/g,
      (_m, t) => `"type":"${String(t).toUpperCase()}"`,
    ),
  );
const CLUSTER_SCHEMA_UPPER = upperSchema(CLUSTER_SCHEMA);
const BATCH_SCHEMA_UPPER = upperSchema(BATCH_SCHEMA);

const OCR_PROMPT = [
  'You read GPS/timestamp watermark cards from field survey photos.',
  'The image is ONLY the bottom 45% band of the photo, shown at reduced size.',
  'There can be one card on the left half and/or one card on the right half.',
  'For each card return: side (left|right), box_2d as normalized [x, y, w, h] in 0..1 relative to this image,',
  'the field values exactly as printed WITHOUT labels and WITHOUT trailing units for accuracy/elevation,',
  'locationText (any place/location line), rawText (all text lines joined by newlines),',
  'backgroundStyle (transparent | semi-transparent | solid), textColor (hex like #ffffff).',
  'Fields: date, time, latitude, longitude, accuracy, elevation, note. Use empty string when a field is absent.',
  'Do not include "ACC:", "Lat", "Long:", "Elev:", "Note:" or trailing "m" in accuracy/elevation.',
  'Return JSON only, matching the schema.',
].join(' ');

const BATCH_PROMPT = [
  'You read GPS/timestamp watermark cards from field survey photos.',
  'This message contains several images. Image 1 is the first image, Image 2 the second, and so on.',
  'Every image is ONLY the bottom 45% band of a different photo, shown at reduced size.',
  'There can be one card on the left half and/or one card on the right half of each image.',
  'For EACH image return one entry in "results" with its 1-based index and its clusters.',
  'For each card return: side (left|right), box_2d as normalized [x, y, w, h] in 0..1 relative to this image,',
  'the field values exactly as printed WITHOUT labels and WITHOUT trailing units for accuracy/elevation,',
  'locationText (any place/location line), rawText (all text lines joined by newlines),',
  'backgroundStyle (transparent | semi-transparent | solid), textColor (hex like #ffffff).',
  'Fields: date, time, latitude, longitude, accuracy, elevation, note. Use empty string when a field is absent.',
  'Do not include "ACC:", "Lat", "Long:", "Elev:", "Note:" or trailing "m" in accuracy/elevation.',
  'Return JSON only, matching the schema. Include one result for every image, in order.',
].join(' ');

function parseDataUrl(image: string): { buffer: Buffer; mime: string } {
  const m = image.match(/^data:([^;]+);base64,(.*)$/s);
  if (m) return { buffer: Buffer.from(m[2], 'base64'), mime: m[1] };
  return { buffer: Buffer.from(image, 'base64'), mime: 'image/jpeg' };
}

/**
 * Prepare an image for Gemini:
 *  - crop the bottom 45% (unless the client already sent the cropped band),
 *  - resize to the given width,
 *  - encode as JPEG with the given quality.
 * The full frame is never sent to the model.
 */
export async function prepareForAi(
  input: Buffer,
  bandAlreadyCropped: boolean,
  targetWidth = 768,
  quality = 82,
): Promise<{ jpeg: Buffer; width: number; height: number }> {
  const meta = await sharp(input).metadata();
  const W = meta.width ?? 0;
  const H = meta.height ?? 0;
  if (!W || !H) throw new Error('Unreadable image');
  let pipe = sharp(input);
  if (!bandAlreadyCropped) {
    const cropH = Math.max(1, Math.floor(H * 0.45));
    pipe = pipe.extract({ left: 0, top: H - cropH, width: W, height: cropH });
  }
  const { data, info } = await pipe
    .resize({ width: targetWidth, withoutEnlargement: false })
    .jpeg({ quality })
    .toBuffer({ resolveWithObject: true });
  return { jpeg: data, width: info.width, height: info.height };
}

let aiClient: any = null;
async function getAiClient(): Promise<any> {
  if (aiClient) return aiClient;
  if (!aiConfigured()) throw new Error('AI is not configured on the server');
  const mod: any = await import('@google/genai');
  const GoogleGenAI = mod.GoogleGenAI ?? mod.default;
  aiClient = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  return aiClient;
}

function extractResponseText(resp: any): string {
  if (!resp) return '';
  if (typeof resp.output_text === 'string' && resp.output_text) return resp.output_text;
  if (typeof resp.text === 'function') {
    try {
      const t = resp.text();
      if (typeof t === 'string' && t) return t;
    } catch {
      // ignore
    }
  }
  const collect = (node: any): string[] => {
    if (!node) return [];
    if (typeof node === 'string') return [node];
    if (Array.isArray(node)) return node.flatMap(collect);
    if (typeof node === 'object') {
      if (typeof node.text === 'string' && node.text) return [node.text];
      const out: string[] = [];
      for (const k of ['outputs', 'output', 'content', 'parts', 'candidates', 'steps', 'message']) {
        if (node[k]) out.push(...collect(node[k]));
      }
      return out;
    }
    return [];
  };
  return collect(resp).join('\n');
}

function parseJsonLoose(text: string): any {
  if (!text) return null;
  const cleaned = text
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function normalizeBox2d(raw: unknown): { x: number; y: number; w: number; h: number } | null {
  if (!Array.isArray(raw) || raw.length < 4) return null;
  const v = raw.slice(0, 4).map((n) => Number(n));
  if (v.some((n) => !Number.isFinite(n))) return null;
  if (Math.max(...v) > 1.5) {
    const [ymin, xmin, ymax, xmax] = v.map((n) => n / 1000);
    return clampBox({ x: xmin, y: ymin, w: xmax - xmin, h: ymax - ymin });
  }
  return clampBox({ x: v[0], y: v[1], w: v[2], h: v[3] });
}

function clampBox(b: { x: number; y: number; w: number; h: number }) {
  const x = Math.max(0, Math.min(1, b.x));
  const y = Math.max(0, Math.min(1, b.y));
  const w = Math.max(0, Math.min(1 - x, b.w));
  const h = Math.max(0, Math.min(1 - y, b.h));
  return { x, y, w, h };
}

function normalizeClusters(payload: any): any[] {
  const raw = Array.isArray(payload?.clusters) ? payload.clusters : [];
  const out: any[] = [];
  for (const c of raw) {
    if (!c || typeof c !== 'object') continue;
    const box = normalizeBox2d(c.box_2d);
    if (!box) continue;
    const side = c.side === 'left' || c.side === 'right' ? c.side : box.x + box.w / 2 < 0.5 ? 'left' : 'right';
    const str = (v: unknown) => (v == null ? '' : String(v).trim());
    out.push({
      side,
      box_2d: [box.x, box.y, box.w, box.h],
      date: str(c.date),
      time: str(c.time),
      latitude: str(c.latitude),
      longitude: str(c.longitude),
      accuracy: str(c.accuracy),
      elevation: str(c.elevation),
      note: str(c.note),
      locationText: str(c.locationText),
      rawText: str(c.rawText),
      backgroundStyle:
        c.backgroundStyle === 'transparent' || c.backgroundStyle === 'semi-transparent' || c.backgroundStyle === 'solid'
          ? c.backgroundStyle
          : undefined,
      textColor: str(c.textColor) || undefined,
    });
  }
  return out;
}

/** Run one model call with the prompt, inline JPEG(s) and a JSON response schema. */
async function runModel(parts: { text?: string; jpegBase64?: string }[], schema: unknown, upper: unknown): Promise<string> {
  const ai = await getAiClient();
  const input: any[] = [];
  for (const p of parts) {
    if (p.text) input.push({ type: 'text', text: p.text });
    if (p.jpegBase64) input.push({ type: 'image', data: p.jpegBase64, mime_type: 'image/jpeg' });
  }
  let text = '';
  let lastErr: unknown = null;
  try {
    const resp = await ai.interactions.create({
      model: AI_MODEL,
      store: false,
      mediaResolution: 'LOW',
      responseSchema: schema,
      generation_config: {
        temperature: 0,
        media_resolution: 'MEDIA_RESOLUTION_LOW',
        response_format: { type: 'text', mime_type: 'application/json', schema: upper },
      },
      input,
    });
    text = extractResponseText(resp);
  } catch (err) {
    lastErr = err;
  }
  if (!text) {
    try {
      const resp = await ai.models.generateContent({
        model: AI_MODEL,
        contents: [
          {
            role: 'user',
            parts: parts.map((p) =>
              p.text ? { text: p.text } : { inlineData: { mimeType: 'image/jpeg', data: p.jpegBase64 } },
            ),
          },
        ],
        config: {
          temperature: 0,
          responseMimeType: 'application/json',
          responseSchema: upper,
          mediaResolution: 'MEDIA_RESOLUTION_LOW',
        },
      });
      text = extractResponseText(resp);
    } catch (err2) {
      console.error('[gemini] failed', lastErr, err2);
      throw new Error('AI OCR request failed.');
    }
  }
  return text;
}

// ---------------------------------------------------------------------------
// GPU mode: forward ONE OCR band to an OpenAI-compatible vLLM endpoint.
// Env: GPU_BASE_URL (e.g. http://127.0.0.1:8000/v1), GPU_MODEL, optional
// GPU_API_KEY, optional GPU_TIMEOUT_MS. The model must accept chat messages
// with an image_url data URL and return JSON matching CLUSTER_SCHEMA.
// ---------------------------------------------------------------------------
interface GpuChatResponse {
  choices?: { message?: { content?: unknown } }[];
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string' ? (p as { text: string }).text : ''))
      .join('');
  }
  return '';
}

async function runGpuOcr(jpeg: Buffer): Promise<string> {
  const baseUrl = (process.env.GPU_BASE_URL ?? '').trim().replace(/\/+$/, '');
  if (!baseUrl) throw new Error('GPU OCR endpoint is not configured');
  const url = `${baseUrl}/chat/completions`;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const gpuKey = (process.env.GPU_API_KEY ?? '').trim();
  if (gpuKey) headers.Authorization = `Bearer ${gpuKey}`;
  const baseBody = {
    model: gpuModel(),
    temperature: 0,
    max_tokens: 1024,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: OCR_PROMPT },
          { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${jpeg.toString('base64')}` } },
        ],
      },
    ],
  };
  const post = (body: unknown) =>
    fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(gpuTimeoutMs()),
    });
  let resp = await post({
    ...baseBody,
    response_format: {
      type: 'json_schema',
      json_schema: { name: 'watermark_clusters', strict: true, schema: CLUSTER_SCHEMA },
    },
  });
  // Some vLLM builds or models reject response_format. Retry once without it.
  if (resp.status === 400) resp = await post(baseBody);
  if (!resp.ok) throw new Error(`GPU OCR HTTP ${resp.status}`);
  const json = (await resp.json()) as GpuChatResponse;
  return contentToText(json?.choices?.[0]?.message?.content);
}

// ---------------------------------------------------------------------------
// Server-side band cache (sha1 of the prepared JPEG -> normalized clusters)
// ---------------------------------------------------------------------------
const AI_CACHE_MAX = 4000;
const aiCache = new Map<string, any[]>();
function cacheGet(key: string): any[] | undefined {
  const hit = aiCache.get(key);
  if (hit) {
    aiCache.delete(key);
    aiCache.set(key, hit);
  }
  return hit;
}
function cacheSet(key: string, val: any[]): void {
  aiCache.set(key, val);
  if (aiCache.size > AI_CACHE_MAX) {
    const first = aiCache.keys().next().value;
    if (first !== undefined) aiCache.delete(first);
  }
}

// ---------------------------------------------------------------------------
// Shared batch helpers (used by the Gemini route and the GPU route)
// ---------------------------------------------------------------------------
interface PendingBand {
  index: number;
  id: string;
  key: string;
  jpeg: Buffer;
}
interface BatchResult {
  id: string;
  clusters: any[];
  cached: boolean;
}

/** Prepare band images once (crop/resize/JPEG), check the cache, and list pending bands. */
async function prepareBatchItems(items: { id?: string; image?: string; band?: boolean }[]): Promise<{
  results: BatchResult[];
  pending: PendingBand[];
}> {
  const results: BatchResult[] = [];
  const pending: PendingBand[] = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const id = String(it.id ?? i);
    if (typeof it.image !== 'string' || it.image.length < 32) {
      results.push({ id, clusters: [], cached: false });
      continue;
    }
    try {
      const { buffer } = parseDataUrl(it.image);
      // 640px wide and q74 keeps text legible while cutting image tokens and bytes.
      const prepared = await prepareForAi(buffer, it.band !== false, 640, 74);
      const key = createHash('sha1').update(prepared.jpeg).digest('hex');
      const hit = cacheGet(key);
      if (hit) {
        results.push({ id, clusters: hit, cached: true });
      } else {
        pending.push({ index: pending.length + 1, id, key, jpeg: prepared.jpeg });
      }
    } catch {
      results.push({ id, clusters: [], cached: false });
    }
  }
  return { results, pending };
}

type GeminiBatchRunner = (pending: PendingBand[]) => Promise<Map<number, any[]>>;

/** One Gemini API call for all pending bands (up to 8 images in one message). */
async function runGeminiBatch(pending: PendingBand[]): Promise<Map<number, any[]>> {
  const parts: { text?: string; jpegBase64?: string }[] = [
    { text: `${BATCH_PROMPT}\nNumber of images: ${pending.length}.` },
  ];
  for (const p of pending) {
    parts.push({ text: `Image ${p.index}:` });
    parts.push({ jpegBase64: p.jpeg.toString('base64') });
  }
  const text = await runModel(parts, BATCH_SCHEMA, BATCH_SCHEMA_UPPER);
  const payload = parseJsonLoose(text);
  const byIndex = new Map<number, any[]>();
  for (const r of Array.isArray(payload?.results) ? payload.results : []) {
    const idx = Number(r?.index);
    if (!Number.isFinite(idx)) continue;
    byIndex.set(Math.round(idx), normalizeClusters(r));
  }
  return byIndex;
}

// Test seam: lets tests replace the Gemini API call with a stub, so fallback can be checked without a real key.
let geminiBatchRunner: GeminiBatchRunner = runGeminiBatch;
export function setGeminiBatchRunnerForTests(fn: GeminiBatchRunner | null): void {
  geminiBatchRunner = fn ?? runGeminiBatch;
}

/** Merge a Gemini result map into the response list and fill the cache. */
function applyBatchResults(pending: PendingBand[], results: BatchResult[], byIndex: Map<number, any[]>): void {
  for (const p of pending) {
    // Tolerate a model that numbers results from 0.
    const clusters = byIndex.get(p.index) ?? byIndex.get(p.index - 1) ?? [];
    if (clusters.length > 0) cacheSet(p.key, clusters);
    results.push({ id: p.id, clusters, cached: false });
  }
}

/** Send each pending band to the GPU endpoint. Returns the bands that failed (bad HTTP, timeout, bad JSON). */
async function runGpuPending(pending: PendingBand[], results: BatchResult[]): Promise<PendingBand[]> {
  const outcomes = await Promise.allSettled(
    pending.map(async (p) => {
      const text = await runGpuOcr(p.jpeg);
      const payload = parseJsonLoose(text);
      if (!payload || !Array.isArray(payload.clusters)) throw new Error('GPU OCR returned no clusters JSON');
      return normalizeClusters(payload);
    }),
  );
  const failed: PendingBand[] = [];
  outcomes.forEach((o, i) => {
    const p = pending[i];
    if (o.status === 'fulfilled') {
      if (o.value.length > 0) cacheSet(p.key, o.value);
      results.push({ id: p.id, clusters: o.value, cached: false });
    } else {
      console.error(`[gpu/ocr/batch] band ${p.id} failed:`, o.reason instanceof Error ? o.reason.message : o.reason);
      failed.push(p);
    }
  });
  return failed;
}

// Single-band OCR for the editor "Run AI OCR" button. The GPU route tries the
// vLLM endpoint first and falls back to Gemini API when a key is set.
async function handleSingleOcr(req: express.Request, res: express.Response, preferGpu: boolean): Promise<void> {
  try {
    const apiReady = aiConfigured();
    const gpuReady = preferGpu && gpuConfigured();
    if (!gpuReady && !apiReady) {
      res.status(503).json({ ok: false, error: 'OCR is not configured on this server.' });
      return;
    }
    const body = req.body ?? {};
    if (typeof body.image !== 'string' || body.image.length < 32) {
      res.status(400).json({ ok: false, error: 'Missing image payload.' });
      return;
    }
    const { buffer } = parseDataUrl(body.image);
    const band = body.band === true;
    let prepared: { jpeg: Buffer; width: number; height: number };
    try {
      prepared = await prepareForAi(buffer, band);
    } catch (err) {
      res.status(400).json({ ok: false, error: 'Could not read image: ' + String(err) });
      return;
    }
    const key = createHash('sha1').update(prepared.jpeg).digest('hex');
    const imageSize = { width: prepared.width, height: prepared.height };
    const hit = cacheGet(key);
    if (hit) {
      res.json({ ok: true, clusters: hit, imageSize, band, cached: true, engine: 'cache' });
      return;
    }
    if (gpuReady) {
      try {
        const gpuText = await runGpuOcr(prepared.jpeg);
        const payload = parseJsonLoose(gpuText);
        if (!payload || !Array.isArray(payload.clusters)) throw new Error('GPU OCR returned no clusters JSON');
        const clusters = normalizeClusters(payload);
        cacheSet(key, clusters);
        res.json({ ok: true, clusters, imageSize, band, cached: false, engine: 'gpu' });
        return;
      } catch (err) {
        console.error('[gpu/ocr] gpu call failed', err);
        if (!apiReady) {
          res.status(502).json({ ok: false, error: 'GPU OCR request failed.' });
          return;
        }
      }
    }
    const text = await runModel(
      [{ text: OCR_PROMPT }, { jpegBase64: prepared.jpeg.toString('base64') }],
      CLUSTER_SCHEMA,
      CLUSTER_SCHEMA_UPPER,
    );
    const clusters = normalizeClusters(parseJsonLoose(text));
    cacheSet(key, clusters);
    res.json({ ok: true, clusters, imageSize, band, cached: false, engine: 'api' });
  } catch (err) {
    console.error('[ocr] error', err);
    res.status(502).json({ ok: false, error: 'OCR request failed.' });
  }
}

// The client uses /api/gemini/ocr in API mode and /api/gpu/ocr in GPU mode.
app.post('/api/gemini/ocr', (req, res) => void handleSingleOcr(req, res, false));
app.post('/api/gpu/ocr', (req, res) => void handleSingleOcr(req, res, true));

// Batched route: up to BATCH_MAX watermark bands in ONE model call.
app.post('/api/gemini/ocr/batch', async (req, res) => {
  try {
    const body = req.body ?? {};
    const items: { id?: string; image?: string; band?: boolean }[] = Array.isArray(body.items) ? body.items : [];
    if (items.length === 0) {
      res.status(400).json({ ok: false, error: 'Missing items.' });
      return;
    }
    if (items.length > BATCH_MAX) {
      res.status(400).json({ ok: false, error: `Too many items (max ${BATCH_MAX}).` });
      return;
    }
    const { results, pending } = await prepareBatchItems(items);
    if (pending.length === 0) {
      res.json({ ok: true, results, modelCalls: 0, aiConfigured: aiConfigured() });
      return;
    }
    if (!aiConfigured()) {
      res.status(503).json({ ok: false, error: 'AI OCR is not configured on this server.', results, modelCalls: 0 });
      return;
    }
    const byIndex = await geminiBatchRunner(pending);
    applyBatchResults(pending, results, byIndex);
    res.json({ ok: true, results, modelCalls: 1, aiConfigured: true });
  } catch (err) {
    console.error('[gemini/ocr/batch] error', err);
    res.status(502).json({ ok: false, error: 'AI batch OCR request failed.' });
  }
});

// GPU route: same request/response shape as the Gemini batch route. Each band
// goes to the vLLM endpoint; failed bands fall back to Gemini API when a key is set.
app.post('/api/gpu/ocr/batch', async (req, res) => {
  try {
    const body = req.body ?? {};
    const items: { id?: string; image?: string; band?: boolean }[] = Array.isArray(body.items) ? body.items : [];
    if (items.length === 0) {
      res.status(400).json({ ok: false, error: 'Missing items.' });
      return;
    }
    if (items.length > BATCH_MAX) {
      res.status(400).json({ ok: false, error: `Too many items (max ${BATCH_MAX}).` });
      return;
    }
    const { results, pending } = await prepareBatchItems(items);
    const gpuReady = gpuConfigured();
    const apiReady = aiConfigured();
    const meta = { mode: 'gpu', aiConfigured: apiReady, gpuConfigured: gpuReady };
    if (pending.length === 0) {
      res.json({ ok: true, ...meta, results, gpuCalls: 0, modelCalls: 0 });
      return;
    }
    if (!gpuReady && !apiReady) {
      res.status(503).json({
        ok: false,
        error: 'No OCR service is configured on this server (set GPU_BASE_URL or GEMINI_API_KEY).',
        ...meta,
        results,
        gpuCalls: 0,
        modelCalls: 0,
      });
      return;
    }
    let failed: PendingBand[] = pending;
    let gpuCalls = 0;
    if (gpuReady) {
      gpuCalls = pending.length;
      failed = await runGpuPending(pending, results);
    }
    // modelCalls counts API fallback calls (0 or 1 per batch), the same field the API route reports.
    let modelCalls = 0;
    if (failed.length > 0) {
      if (apiReady) {
        const byIndex = await geminiBatchRunner(failed);
        applyBatchResults(failed, results, byIndex);
        modelCalls = 1;
      } else {
        for (const p of failed) results.push({ id: p.id, clusters: [], cached: false });
      }
    }
    res.json({ ok: true, ...meta, results, gpuCalls, modelCalls });
  } catch (err) {
    console.error('[gpu/ocr/batch] error', err);
    res.status(502).json({ ok: false, error: 'GPU batch OCR request failed.' });
  }
});

// Optional: serve the built app for preview.
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(__dirname, '..', 'dist');
if (existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get(/^(?!\/api\/).*/, (_req, res) => {
    res.sendFile(path.join(distDir, 'index.html'));
  });
}

// Start the listener only when this file is run directly (tests import `app`).
const selfPath = fileURLToPath(import.meta.url);
const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const isMain = process.platform === 'win32' ? entryPath.toLowerCase() === path.resolve(selfPath).toLowerCase() : entryPath === path.resolve(selfPath);
if (isMain) {
  app.listen(PORT, '127.0.0.1', () => {
    console.log(
      `FieldStamp Turbo server listening on http://127.0.0.1:${PORT} (aiConfigured=${aiConfigured()}, gpuConfigured=${gpuConfigured()}, ocrMode=${ocrMode()})`,
    );
  });
}

export { app };
