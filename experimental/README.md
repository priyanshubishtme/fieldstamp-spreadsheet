# FieldStamp Turbo (Experimental)

A separate, faster build of FieldStamp Batch Studio. The stable app in the parent folder is not changed.
Turbo keeps the same workflow (load ZIP → review pending cards → options → Process Batch) and the same output rules, and adds speed and AI-cost features.

## Run

From this `experimental/` folder (dependencies come from the parent `node_modules`):

```bash
npm run server   # API on http://127.0.0.1:8790 (env FIELDSTAMP_TURBO_PORT)
npm run dev      # UI on http://127.0.0.1:5180 (proxies /api to 8790)
```

Open http://127.0.0.1:5180. Use **Load Demo Batch**, then **Process Batch**, or **Run 24-photo benchmark** (4 copies of the demo, unique paths so caches cannot help) and then **Process Batch**.

## What is faster

- **6 OCR workers** (was up to 4) in one warm pool; workers warm up while the ZIP loads.
- **Skip OCR for keep-original photos** (phone storage in the sheet): they stay byte-identical, so OCR is not run at all.
- **Batched UI updates**: records, logs and progress merge every 150 ms, so 3,500 photos do not cause 3,500 React renders.
- **Windowed gallery**: only 24 cards render at first; "Show 48 more" adds more.
- **OCR cache** keyed by path + byte length; re-processing the same ZIP reuses OCR results.
- **Turbo speed panel**: live throughput (photo/s), elapsed time, projected time for 3,500 photos, OCR and AI counters.

## AI OCR: lower cost

- AI OCR runs only when local OCR did not resolve every field.
- **Batched calls**: `POST /api/gemini/ocr/batch` sends up to **8 watermark bands in one model call**; the client groups waiting photos into batches of 8 (or flushes after 200 ms).
- **Smaller payloads**: bands are 512 px wide q72 from the browser, then 640 px q74 on the server, with low media resolution. Only the bottom 45% band is sent, never the full photo.
- **Two caches**: browser cache keyed by band content hash, and server cache keyed by sha1 of the prepared JPEG. Repeats cost zero calls.
- The panel shows model calls vs. calls saved (batching + cache).

## OCR mode: API (default) or GPU

The OCR engine is selected by env vars on the API server:

- **API mode (default):** leave `OCR_MODE` unset or set `OCR_MODE=api`. The browser calls `/api/gemini/ocr/batch` (Gemini API).
- **GPU mode:** set `OCR_MODE=gpu` and `GPU_BASE_URL` to an OpenAI-compatible vLLM endpoint (for example `http://127.0.0.1:8000/v1`), plus `GPU_MODEL` (default `Qwen/Qwen2.5-VL-7B-Instruct`). Optional: `GPU_API_KEY`, `GPU_TIMEOUT_MS`.

In GPU mode the browser calls `/api/gpu/ocr/batch` (and `/api/gpu/ocr` for the editor button). The route sends each bottom-band JPEG to `GPU_BASE_URL/chat/completions` with `response_format` JSON schema, and keeps the same server cache and 8-band batch limit. If a GPU request fails, the route falls back to Gemini API when `GEMINI_API_KEY` is set. With no key, the photo keeps its local OCR result. `/api/health` reports `ocrMode`, `gpuConfigured` and `aiConfigured`; the header shows `AI ready (GPU)` or `AI ready (API)`.

No real GPU is needed to test the route:

```bash
npm run test:server   # starts a local mock vLLM server and checks success, cache, retry, fallback
```

## Same rules as the stable app

- Edited photos are saved as `<stem>_stamped.jpg`; untouched photos keep their original path and original bytes.
- Photo 5 and 6 of the demo stay byte-identical; photo 1 changes only inside the ACC token box; photo 2 removes the left card and keeps the Note; EXIF/XMP/ICC/IPTC/COM metadata is preserved.
- Metadata preservation: existing EXIF/XMP/ICC/IPTC/COM blocks are kept; only EXIF tags for updated fields are changed.

## Checks

```bash
npm run typecheck
npm test
npm run test:server
npm run build
```
