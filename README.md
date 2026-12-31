# FieldStamp · Spreadsheet corrections

Start here when you have a correction sheet and the original archive. Check one exported copy against its source before processing the whole batch. To inspect watermark text with local OCR, see [FieldStamp OCR](https://github.com/priyanshubishtme/fieldstamp-ocr).

**Where to start**

Start with two sample photos and a correction sheet. Match the filenames, verify dates and coordinates, then compare the exported copies with the originals. Keep the source archive unchanged.

Batch-corrects GPS, timestamp and accuracy watermarks plus EXIF on field survey photos, driven by a ZIP of originals and an Excel correction sheet.

EXIF editing here is a derivative re-stamp: edited outputs are new files with updated metadata and watermark pixels, while the original photos in the source ZIP stay untouched.

## Stack

- React 18 + Vite + TypeScript (`strict`) + Tailwind CSS
- Express (Node 20+) API server
- `jszip`, `xlsx` (SheetJS 0.20.3 from the SheetJS CDN tarball), `piexifjs`, `tesseract.js`, `sharp` (server only), `@google/genai` (server only, for AI OCR), `tsx` (dev: runs the TS server and `node:test` TS files)

## Run

```bash
npm install
npm run server   # API on http://127.0.0.1:8787  (GET /api/health, POST /api/gemini/ocr)
npm run dev      # UI on http://127.0.0.1:5173  (proxies /api to :8787)
```

Optional AI OCR: copy `.env.example` to `.env` and set `GEMINI_API_KEY`. The key stays on the server; `/api/health` only reports `aiConfigured: true|false`. Without a key, the app uses local tesseract OCR and the pixel-heuristic fallback.

## Test / build

```bash
npm test          # node:test siblings for every file in src/utils/
npm run typecheck
npm run build
```

## Workflow

1. **Load first.** Choose a ZIP (or click **Load Demo Batch (6 Photos)**). The app reads only the archive and lists every photo as `Pending` with its original before/after preview. Nothing is processed yet. Click any pending card to preview the original photo.
2. **Choose options.** Load a correction sheet (`.xlsx`, `.xls`, `.csv`). When the workbook has more than one worksheet, a **Sheet** selector appears under the upload card. Pick the **Double Watermark Rule**, **Edit Method** (`Surgical` or `Full Redraw`), and optional Block / Site / Activity filters. Changing an option after a run marks the batch as stale; it never re-runs by itself.
3. **Press Process Batch.** Photos are processed several at a time (bounded by the OCR worker pool). Cards update in place as each photo finishes. Completed cards can be opened in the editor while other photos are still running. **Cancel** stops the run.
4. **Change files at any time.** `Change ZIP` and `Change Sheet` stay enabled during processing; a new ZIP cancels the old run, clears results, and loads the new archive as pending. Press **Process Batch** again to run.

## How it works

1. **Match** rows: exact filename → stem → proposed output filename (`<stem>_stamped.jpg`) → isolated `record_id` → fuzzy filename → unique Block+Site+Activity. Ambiguous ties stay unmatched.
2. **OCR** the bottom 45% band locally in a pool of web workers (OffscreenCanvas + one reused tesseract worker per pool slot, PSM 6, `{ blocks: true }`), split at x=0.5, preprocess (2x upscale below 900px, grayscale, conditional invert when mean < 96 and range > 40, contrast stretch), map boxes to normalized full-image coordinates, then expand value boxes to card boundaries. Small demo frames use the full half band; large frames are cropped to the heuristic ink box and the OCR input width is capped at 1280px. Workers warm up during ZIP load so the first photo does not wait for tesseract. Pixel heuristic fallback when OCR finds nothing. AI OCR (`POST /api/gemini/ocr`, `gemini-2.5-flash-lite`, `store: false`, low media resolution) runs only when local OCR did not resolve all seven fields exactly, at most one call per five photos; the server crops the bottom 45%, resizes to 768px, JPEG q82, and never sends the full frame.
3. **Reconcile** every field (`reconcile(before, excel)`): blank → `missing-in-excel`, equal after `norm` → `matched-unchanged`, phone storage / unmatched / unparseable / no confident token in surgical mode → `issue-preserved`, else `update` carrying the SheetJS `.w` display text verbatim (`6.0000` stays `6.0000`). Zero updates and no removal box returns the original `Uint8Array` by reference.
4. **Render** on canvas. Surgical mode locates value-only tokens (`locateValue`, no labels, no trailing units), measures the old glyph ink extents (size, baseline, left edge, colour), inpaints the token box (linear gradient for uniform cards, vertical column interpolation for textured cards), and redraws only differing tokens clipped to the token box. Full redraw inpaints the card and rebuilds every field, merges `ACC` + `Elev` on one line when both exist, and re-emits surviving extra lines via `dedupeExtras`. Duplicate/removal boxes use bilinear boundary interpolation with subtle grain and 4px feathering. The toolbar and the editor show the difference between the two methods.
5. **EXIF** is mutated tag-by-tag with piexifjs (`GPSLatitude`/`Ref`, `GPSLongitude`/`Ref`, `GPSAltitude`/`Ref`, `GPSHPositioningError`, `DateTimeOriginal`, `DateTimeDigitized`, `DateTime`). The old Exif APP1 is dropped and the new one inserted after the last APP0; every other segment (XMP APP1, ICC APP2, IPTC APP13, COM) is re-emitted byte-identical. `piexif.insert` is not used for reassembly.
6. **Export** loads the source ZIP with JSZip, overwrites only edited entries at their exact nested paths (output goes to `<stem>_stamped.jpg` next to the original), and attaches `flags-report.xlsx` with sheets `Flags Report`, `Double Watermarks`, `All Processed`. The report includes the chosen `Edit Method` and `Double WM Action` per photo. Untouched photos, subfolders, non-image files and empty folders pass through byte-for-byte. Above 500 photos the export should stream (fflate in-browser or yauzl/yazl in Node); `planExportStrategy` marks the threshold.

## Phone storage

Flagged when the filename or path contains `phone`, `storage`, `whatsapp` or `gallery`, when EXIF software/camera heuristics look like a phone, or when `keep_original` is truthy in Excel. Flagged photos stay byte-for-byte untouched unless the operator clears **Keep Original (Phone Storage)** in the editor.

## Demo batch

Six 1600x1200 canvas JPEGs (seeded PRNG placement, EXIF written with `piexif.insert`, watermark drawn in pixels) and a 6-row correction sheet:

1. `FS-0001_ACC.jpg` — ACC `5.089` → `6.0000` surgical only.
2. `FS-0002_double_semi.jpg` — double semi-transparent; left removed, right GPS/ACC/Elev updated, Note kept.
3. `FS-0003_REC-003_survey.jpg` — matched by isolated `record_id`; date/time match, GPS/ACC update.
4. `FS-0004_double-transparent.jpg` — double transparent; blank Excel ACC and Elev preserved.
5. `WhatsApp_Image_2026-03-11_at_10.22.45.jpg` — phone storage; output byte-identical.
6. `FS-0006_allmatch.jpg` — all fields match; output byte-identical.

## File list

```
index.html, package.json, tsconfig.json, vite.config.ts, tailwind.config.js, postcss.config.js,
src/main.tsx, src/App.tsx, src/index.css, src/types.ts, src/pipeline.ts
src/utils/{jpegMeta,exifMutate,reconcile,tokenLocate,boxExpand,dedupeExtras,ocrPreprocess,
  xlsxParse,match,zipClone,flagsReport,heuristicOcr}.ts  (+ a node:test sibling for each)
src/worker/ocr.worker.ts
src/components/{UploadStrip,Gallery,EditorModal,Filters,LogTerminal,StatusBar,FlagsTab,ExcelTab}.tsx
src/demo/generateBatch.ts
server/index.ts
```

## Code reuse

The [MIT license](LICENSE) applies to original source code contributed by Priyanshu Bisht and participating collaborators who authorized this license. This grant excludes third-party code, artwork, media, fonts, model weights, datasets, personal documents and branding. Existing notices and attribution requirements remain in effect.
