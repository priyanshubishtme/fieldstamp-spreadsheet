// FieldStamp Batch Studio API server.
// The Gemini key stays server-side. No key is ever returned in a response body.
import express from 'express';
import sharp from 'sharp';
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

// Use a dedicated variable so a platform-injected PORT does not collide with this API.
const PORT = Number(process.env.FIELDSTAMP_PORT ?? 8787);
const AI_MODEL = 'gemini-2.5-flash-lite';

const app = express();
app.use(express.json({ limit: '15mb' }));

function aiConfigured(): boolean {
  return Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0);
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, aiConfigured: aiConfigured() });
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

// Gemini uses upper-case schema types on some SDK paths; provide an uppercase copy for the fallback.
const CLUSTER_SCHEMA_UPPER = JSON.parse(
  JSON.stringify(CLUSTER_SCHEMA).replace(/"type":"(object|array|string|number)"/g, (_m, t) => `"type":"${String(t).toUpperCase()}"`),
);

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

function parseDataUrl(image: string): { buffer: Buffer; mime: string } {
  const m = image.match(/^data:([^;]+);base64,(.*)$/s);
  if (m) return { buffer: Buffer.from(m[2], 'base64'), mime: m[1] };
  return { buffer: Buffer.from(image, 'base64'), mime: 'image/jpeg' };
}

/**
 * Prepare the image for Gemini:
 *  - crop the bottom 45% (unless the client already sent the cropped band),
 *  - resize to 768px wide,
 *  - encode as JPEG q82.
 * The full frame is never sent to the model.
 */
export async function prepareForAi(
  input: Buffer,
  bandAlreadyCropped: boolean,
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
    .resize({ width: 768, withoutEnlargement: false })
    .jpeg({ quality: 82 })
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
  // Interactions API: outputs -> content blocks with text.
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
  // Values on a 0..1000 scale (Gemini box_2d convention [ymin, xmin, ymax, xmax]).
  if (Math.max(...v) > 1.5) {
    const [ymin, xmin, ymax, xmax] = v.map((n) => n / 1000);
    return clampBox({ x: xmin, y: ymin, w: xmax - xmin, h: ymax - ymin });
  }
  // Normalized [x, y, w, h].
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

app.post('/api/gemini/ocr', async (req, res) => {
  try {
    if (!aiConfigured()) {
      res.status(503).json({ ok: false, error: 'AI OCR is not configured on this server.' });
      return;
    }
    const body = req.body ?? {};
    if (typeof body.image !== 'string' || body.image.length < 32) {
      res.status(400).json({ ok: false, error: 'Missing image payload.' });
      return;
    }
    const { buffer } = parseDataUrl(body.image);
    // Accept either a full-frame image (server crops bottom 45%) or the already-cropped band.
    const band = body.band === true;
    let prepared: { jpeg: Buffer; width: number; height: number };
    try {
      prepared = await prepareForAi(buffer, band);
    } catch (err) {
      res.status(400).json({ ok: false, error: 'Could not read image: ' + String(err) });
      return;
    }

    const ai = await getAiClient();
    const b64 = prepared.jpeg.toString('base64');
    const input = [
      { type: 'text', text: OCR_PROMPT },
      { type: 'image', data: b64, mime_type: 'image/jpeg' },
    ];

    let text = '';
    let lastErr: unknown = null;
    // Preferred path: Interactions API with server-side key, store: false, low media resolution.
    try {
      // TODO: verify interactions.create shape against the installed @google/genai build.
      const resp = await ai.interactions.create({
        model: AI_MODEL,
        store: false,
        mediaResolution: 'LOW',
        responseSchema: CLUSTER_SCHEMA,
        generation_config: {
          temperature: 0,
          media_resolution: 'MEDIA_RESOLUTION_LOW',
          response_format: { type: 'text', mime_type: 'application/json', schema: CLUSTER_SCHEMA_UPPER },
        },
        input,
      });
      text = extractResponseText(resp);
    } catch (err) {
      lastErr = err;
    }

    if (!text) {
      // Fallback path: models.generateContent with JSON response schema.
      try {
        const resp = await ai.models.generateContent({
          model: AI_MODEL,
          contents: [
            {
              role: 'user',
              parts: [
                { text: OCR_PROMPT },
                { inlineData: { mimeType: 'image/jpeg', data: b64 } },
              ],
            },
          ],
          config: {
            temperature: 0,
            responseMimeType: 'application/json',
            responseSchema: CLUSTER_SCHEMA_UPPER,
            mediaResolution: 'MEDIA_RESOLUTION_LOW',
          },
        });
        text = extractResponseText(resp);
      } catch (err2) {
        console.error('[gemini/ocr] failed', lastErr, err2);
        res.status(502).json({ ok: false, error: 'AI OCR request failed.', clusters: [] });
        return;
      }
    }

    const payload = parseJsonLoose(text);
    const clusters = normalizeClusters(payload);
    res.json({
      ok: true,
      clusters,
      imageSize: { width: prepared.width, height: prepared.height },
      band,
    });
  } catch (err) {
    console.error('[gemini/ocr] error', err);
    res.status(500).json({ ok: false, error: 'Server error.' });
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

app.listen(PORT, '127.0.0.1', () => {
  console.log(`FieldStamp server listening on http://127.0.0.1:${PORT} (aiConfigured=${aiConfigured()})`);
});
