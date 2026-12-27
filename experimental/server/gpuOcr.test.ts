// GPU OCR mode tests. They use a local mock vLLM server only; no real GPU or API is called.
// Run: node --import tsx --test server/gpuOcr.test.ts   (or: npm run test:server)
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import sharp from 'sharp';

// Start from the default configuration: API mode, no keys, no GPU URL.
process.env.OCR_MODE = 'api';
delete process.env.GEMINI_API_KEY;
delete process.env.GPU_BASE_URL;
delete process.env.GPU_MODEL;
delete process.env.GPU_API_KEY;
delete process.env.GPU_TIMEOUT_MS;

const { app, setGeminiBatchRunnerForTests } = await import('./index');

type MockMode = 'ok' | 'fail' | 'require-no-schema' | 'garbage';
let mockMode: MockMode = 'ok';
const mockRequests: { url: string; auth: string | undefined; body: any }[] = [];

const MOCK_CLUSTER = {
  side: 'left',
  box_2d: [0.1, 0.2, 0.3, 0.15],
  date: '2026-01-02',
  time: '10:00',
  latitude: '1.23',
  longitude: '4.56',
  accuracy: '5',
  elevation: '10',
  note: '',
  locationText: '',
  rawText: '2026-01-02 10:00\nACC: 5 m',
  backgroundStyle: 'solid',
  textColor: '#ffffff',
};

const mock = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c) => chunks.push(c as Buffer));
  req.on('end', () => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404, { 'Content-Type': 'application/json' }).end('{"error":"not found"}');
      return;
    }
    let body: any = null;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"error":"bad json"}');
      return;
    }
    mockRequests.push({ url: req.url, auth: req.headers.authorization, body });
    if (mockMode === 'fail') {
      res.writeHead(500, { 'Content-Type': 'application/json' }).end('{"error":"mock gpu down"}');
      return;
    }
    if (mockMode === 'require-no-schema' && body.response_format) {
      res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"error":"response_format not supported"}');
      return;
    }
    const content = mockMode === 'garbage' ? 'not json at all' : JSON.stringify({ clusters: [MOCK_CLUSTER] });
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(
      JSON.stringify({
        id: 'mock-1',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      }),
    );
  });
});

let apiBase = '';
let mockBase = '';
let apiServer: http.Server;
let imageCounter = 0;

/** Make a small unique JPEG data URL, so each test gets its own server cache keys. */
async function freshBand(): Promise<string> {
  imageCounter++;
  const buf = await sharp({
    create: { width: 96, height: 48, channels: 3, background: { r: (imageCounter * 37) % 256, g: (imageCounter * 91) % 256, b: (imageCounter * 53) % 256 } },
  })
    .jpeg()
    .toBuffer();
  return `data:image/jpeg;base64,${buf.toString('base64')}`;
}

async function postJson(path: string, body: unknown): Promise<{ status: number; json: any }> {
  const resp = await fetch(`${apiBase}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: resp.status, json: await resp.json() };
}

function useGpuEnv(overrides: { apiKey?: string } = {}): void {
  process.env.OCR_MODE = 'gpu';
  process.env.GPU_BASE_URL = `${mockBase}/v1`;
  process.env.GPU_MODEL = 'mock/qwen2.5-vl-7b';
  process.env.GPU_API_KEY = 'secret-gpu';
  if (overrides.apiKey) process.env.GEMINI_API_KEY = overrides.apiKey;
  else delete process.env.GEMINI_API_KEY;
}

function resetEnv(): void {
  process.env.OCR_MODE = 'api';
  delete process.env.GEMINI_API_KEY;
  delete process.env.GPU_BASE_URL;
  delete process.env.GPU_MODEL;
  delete process.env.GPU_API_KEY;
  delete process.env.GPU_TIMEOUT_MS;
  setGeminiBatchRunnerForTests(null);
  mockMode = 'ok';
}

before(async () => {
  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', () => resolve()));
  mockBase = `http://127.0.0.1:${(mock.address() as AddressInfo).port}`;
  apiServer = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => apiServer.once('listening', () => resolve()));
  apiBase = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => apiServer.close(() => resolve()));
  await new Promise<void>((resolve) => mock.close(() => resolve()));
});

test('API is the default mode, even when a GPU URL is set', async () => {
  resetEnv();
  let r = await fetch(`${apiBase}/api/health`).then((x) => x.json());
  assert.equal(r.ocrMode, 'api');
  assert.equal(r.gpuConfigured, false);
  assert.equal(r.aiConfigured, false);

  process.env.GPU_BASE_URL = `${mockBase}/v1`;
  r = await fetch(`${apiBase}/api/health`).then((x) => x.json());
  assert.equal(r.ocrMode, 'api', 'GPU URL alone does not change the default mode');
  assert.equal(r.gpuConfigured, true);
  assert.equal(r.aiConfigured, false);

  process.env.OCR_MODE = 'gpu';
  r = await fetch(`${apiBase}/api/health`).then((x) => x.json());
  assert.equal(r.ocrMode, 'gpu');
  resetEnv();
});

test('GPU route returns 503 when neither GPU nor API is configured', async () => {
  resetEnv();
  const { status, json } = await postJson('/api/gpu/ocr/batch', { items: [{ id: 'a', image: await freshBand(), band: true }] });
  assert.equal(status, 503);
  assert.equal(json.ok, false);
});

test('GPU route forwards each band to the mock vLLM endpoint and returns clusters', async () => {
  resetEnv();
  useGpuEnv();
  mockMode = 'ok';
  const before0 = mockRequests.length;
  const { status, json } = await postJson('/api/gpu/ocr/batch', {
    items: [
      { id: 'a', image: await freshBand(), band: true },
      { id: 'b', image: await freshBand(), band: true },
    ],
  });
  assert.equal(status, 200);
  assert.equal(json.ok, true);
  assert.equal(json.mode, 'gpu');
  assert.equal(json.gpuCalls, 2);
  assert.equal(json.modelCalls, 0);
  assert.equal(json.results.length, 2);
  for (const r of json.results) {
    assert.equal(r.cached, false);
    assert.equal(r.clusters.length, 1);
    assert.equal(r.clusters[0].side, 'left');
    assert.equal(r.clusters[0].date, '2026-01-02');
    assert.equal(r.clusters[0].accuracy, '5');
    assert.deepEqual(r.clusters[0].box_2d, [0.1, 0.2, 0.3, 0.15]);
  }
  const sent = mockRequests.slice(before0);
  assert.equal(sent.length, 2);
  for (const req of sent) {
    assert.equal(req.auth, 'Bearer secret-gpu');
    assert.equal(req.body.model, 'mock/qwen2.5-vl-7b');
    assert.equal(req.body.temperature, 0);
    assert.equal(req.body.response_format.type, 'json_schema');
    const content = req.body.messages[0].content;
    assert.equal(content[0].type, 'text');
    assert.equal(content[1].type, 'image_url');
    assert.ok(String(content[1].image_url.url).startsWith('data:image/jpeg;base64,'), 'sends the band as a data URL');
  }
  resetEnv();
});

test('server cache stops a second GPU call for the same bands', async () => {
  resetEnv();
  useGpuEnv();
  mockMode = 'ok';
  const img1 = await freshBand();
  const img2 = await freshBand();
  const items = [
    { id: 'a', image: img1, band: true },
    { id: 'b', image: img2, band: true },
  ];
  const first = await postJson('/api/gpu/ocr/batch', { items });
  assert.equal(first.status, 200);
  assert.equal(first.json.gpuCalls, 2);
  const countAfterFirst = mockRequests.length;

  const second = await postJson('/api/gpu/ocr/batch', { items });
  assert.equal(second.status, 200);
  assert.equal(second.json.gpuCalls, 0);
  assert.equal(second.json.results.length, 2);
  assert.ok(second.json.results.every((r: any) => r.cached === true));
  assert.equal(mockRequests.length, countAfterFirst, 'cached bands make no new GPU request');
  resetEnv();
});

test('GPU route retries without response_format when the endpoint rejects it', async () => {
  resetEnv();
  useGpuEnv();
  mockMode = 'require-no-schema';
  const before0 = mockRequests.length;
  const { status, json } = await postJson('/api/gpu/ocr/batch', {
    items: [
      { id: 'a', image: await freshBand(), band: true },
      { id: 'b', image: await freshBand(), band: true },
    ],
  });
  assert.equal(status, 200);
  assert.equal(json.gpuCalls, 2);
  assert.equal(json.results.every((r: any) => r.clusters.length === 1), true);
  const sent = mockRequests.slice(before0);
  assert.equal(sent.length, 4, '2 rejected attempts + 2 retries');
  assert.ok(sent[0].body.response_format);
  assert.equal(sent[2].body.response_format, undefined);
  resetEnv();
});

test('bad GPU JSON counts as a failure', async () => {
  resetEnv();
  useGpuEnv();
  mockMode = 'garbage';
  const { status, json } = await postJson('/api/gpu/ocr/batch', {
    items: [{ id: 'a', image: await freshBand(), band: true }],
  });
  assert.equal(status, 200);
  assert.equal(json.gpuCalls, 1);
  assert.equal(json.modelCalls, 0);
  assert.deepEqual(json.results[0].clusters, []);
  resetEnv();
});

test('GPU failure falls back to the API path when GEMINI_API_KEY is set', async () => {
  resetEnv();
  useGpuEnv({ apiKey: 'test-key' });
  mockMode = 'fail';
  let fallbackSeen = 0;
  // Stub the Gemini call: the test must not call the real API.
  setGeminiBatchRunnerForTests(async (pending) => {
    fallbackSeen = pending.length;
    const out = new Map<number, any[]>();
    for (const p of pending) {
      out.set(p.index, [{ side: 'right', box_2d: [0.5, 0.2, 0.3, 0.15], rawText: 'from api', date: '2025-12-31' }]);
    }
    return out;
  });
  const { status, json } = await postJson('/api/gpu/ocr/batch', {
    items: [
      { id: 'a', image: await freshBand(), band: true },
      { id: 'b', image: await freshBand(), band: true },
    ],
  });
  assert.equal(status, 200);
  assert.equal(json.ok, true);
  assert.equal(json.gpuCalls, 2);
  assert.equal(json.modelCalls, 1);
  assert.equal(fallbackSeen, 2, 'the API fallback got the two failed bands in one batch');
  assert.equal(json.results.length, 2);
  for (const r of json.results) {
    assert.equal(r.clusters[0].side, 'right');
    assert.equal(r.clusters[0].rawText, 'from api');
    assert.equal(r.clusters[0].date, '2025-12-31');
  }
  resetEnv();
});

test('only failed GPU bands go to the API fallback', async () => {
  resetEnv();
  useGpuEnv({ apiKey: 'test-key' });
  mockMode = 'ok';
  let fallbackIds: string[] = [];
  setGeminiBatchRunnerForTests(async (pending) => {
    fallbackIds = pending.map((p) => p.id);
    const out = new Map<number, any[]>();
    for (const p of pending) out.set(p.index, [{ side: 'right', box_2d: [0.5, 0.2, 0.3, 0.15], rawText: 'from api' }]);
    return out;
  });
  // Bad data URL for item "b" makes prepare skip it, so only "a" reaches the GPU.
  const { status, json } = await postJson('/api/gpu/ocr/batch', {
    items: [
      { id: 'a', image: await freshBand(), band: true },
      { id: 'b', image: 'not-an-image', band: true },
    ],
  });
  assert.equal(status, 200);
  assert.equal(json.gpuCalls, 1);
  assert.equal(json.modelCalls, 0, 'successful GPU batch does not call the API');
  assert.equal(fallbackIds.length, 0);
  assert.equal(json.results.length, 2);
  resetEnv();
});

test('single-band GPU route returns engine=gpu and caches the result', async () => {
  resetEnv();
  useGpuEnv();
  mockMode = 'ok';
  const image = await freshBand();
  const first = await postJson('/api/gpu/ocr', { image, band: true });
  assert.equal(first.status, 200);
  assert.equal(first.json.ok, true);
  assert.equal(first.json.engine, 'gpu');
  assert.equal(first.json.cached, false);
  assert.equal(first.json.clusters.length, 1);
  const count = mockRequests.length;
  const second = await postJson('/api/gpu/ocr', { image, band: true });
  assert.equal(second.status, 200);
  assert.equal(second.json.engine, 'cache');
  assert.equal(second.json.cached, true);
  assert.equal(mockRequests.length, count);

  // GPU fails and no API key: single route reports 502 so the editor can show an error.
  mockMode = 'fail';
  const failed = await postJson('/api/gpu/ocr', { image: await freshBand(), band: true });
  assert.equal(failed.status, 502);
  resetEnv();
});
