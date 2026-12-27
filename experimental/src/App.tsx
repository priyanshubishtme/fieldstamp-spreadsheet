import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import JSZip from 'jszip';
import type {
  BatchContext,
  DoubleRule,
  EditMethod,
  LogLine,
  PhotoRecord,
  StatusFilter,
} from './types';
import { defaultStyle, matchesStatusFilter } from './types';
import UploadStrip from './components/UploadStrip';
import Filters from './components/Filters';
import StatusBar from './components/StatusBar';
import Gallery from './components/Gallery';
import LogTerminal from './components/LogTerminal';
import FlagsTab from './components/FlagsTab';
import ExcelTab from './components/ExcelTab';
import EditorModal from './components/EditorModal';
import {
  processBatch,
  loadZipPhotos,
  prewarmOcr,
  exportBatchZip,
  downloadBytes,
  turboStats,
  resetTurboStats,
  setOcrMode,
  type AiBudget,
  type LoadedPhoto,
  type PhotoOverride,
} from './pipeline';
import {
  parseWorkbook,
  listWorkbookSheets,
  buildSampleTemplate,
  type ParsedWorkbook,
} from './utils/xlsxParse';
import { generateDemoBatch } from './demo/generateBatch';

type Tab = 'workspace' | 'flags' | 'excel';

interface ZipState {
  name: string;
  bytes: Uint8Array;
}

interface ExcelState extends ParsedWorkbook {
  name: string;
  bytes: Uint8Array;
  sheetNames: string[];
}

const RULE_OPTIONS: { value: DoubleRule; label: string }[] = [
  { value: 'remove-left-keep-right', label: 'Remove Left, Keep Right' },
  { value: 'keep-left-remove-right', label: 'Keep Left, Remove Right' },
  { value: 'edit-left-only', label: 'Edit Left Only' },
];

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function makePendingRecord(photo: LoadedPhoto, rule: DoubleRule, method: EditMethod): PhotoRecord {
  return {
    id: photo.path,
    originalPath: photo.path,
    filename: photo.filename,
    outputPath: photo.path,
    matched: false,
    width: 0,
    height: 0,
    originalBytes: photo.bytes,
    outputBytes: photo.bytes,
    beforeUrl: photo.beforeUrl,
    afterUrl: photo.beforeUrl,
    before: {},
    exifBefore: {},
    excel: {},
    final: {},
    actions: {
      date: 'missing-in-excel',
      time: 'missing-in-excel',
      latitude: 'missing-in-excel',
      longitude: 'missing-in-excel',
      accuracy: 'missing-in-excel',
      elevation: 'missing-in-excel',
      note: 'missing-in-excel',
    },
    diff: {
      date: 'kept',
      time: 'kept',
      latitude: 'kept',
      longitude: 'kept',
      accuracy: 'kept',
      elevation: 'kept',
      note: 'kept',
    },
    clusters: [],
    primarySide: 'right',
    hasDouble: false,
    boxes: [],
    duplicateBox: false,
    flags: [],
    phoneStorage: false,
    phoneReasons: [],
    doubleRule: rule,
    editMethod: method,
    style: defaultStyle(),
    status: 'pending',
    byteIdentical: false,
    updatedFields: [],
    unchangedFields: [],
    exifUpdatedTags: [],
    ocrEngine: 'none',
    ocrExact: false,
    aiUsed: false,
    ocrRawText: '',
    originalMetadataPreserved: true,
  };
}

export default function App() {
  const [tab, setTab] = useState<Tab>('workspace');
  const [zip, setZip] = useState<ZipState | null>(null);
  const [excel, setExcel] = useState<ExcelState | null>(null);
  const [records, setRecords] = useState<PhotoRecord[]>([]);
  const [loadingZip, setLoadingZip] = useState(false);
  const [generatingDemo, setGeneratingDemo] = useState(false);
  const [busy, setBusy] = useState(false);
  const [hasRun, setHasRun] = useState(false);
  const [batchStale, setBatchStale] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [progress, setProgress] = useState({ done: 0, total: 0, stage: '' });
  const [logs, setLogs] = useState<LogLine[]>([]);
  const [filter, setFilter] = useState<StatusFilter>('all');
  const [doubleRule, setDoubleRule] = useState<DoubleRule>('remove-left-keep-right');
  const [editMethod, setEditMethod] = useState<EditMethod>('surgical');
  const [context, setContext] = useState<BatchContext>({});
  const [editingId, setEditingId] = useState<string | null>(null);
  const [aiConfigured, setAiConfigured] = useState(false);
  const [ocrMode, setOcrModeState] = useState<'api' | 'gpu'>('api');

  const [statsTick, setStatsTick] = useState(0);
  const [floatDone, setFloatDone] = useState(0);
  const [benchInfo, setBenchInfo] = useState<{ label: string; ms: number; count: number } | null>(null);

  const overridesRef = useRef<Map<string, PhotoOverride>>(new Map());
  const aiBudgetRef = useRef<AiBudget>({ used: 0, max: 0 });
  const urlsRef = useRef<string[]>([]);
  const busyRef = useRef(false);
  const runIdRef = useRef(0);
  const photosRef = useRef<LoadedPhoto[]>([]);
  const logBufRef = useRef<LogLine[]>([]);
  const recBufRef = useRef<Map<string, PhotoRecord>>(new Map());
  const progBufRef = useRef<{ done: number; total: number; stage: string } | null>(null);
  const startRef = useRef(0);

  const log = useCallback((level: LogLine['level'], text: string) => {
    const time = new Date().toLocaleTimeString('en-GB', { hour12: false });
    logBufRef.current.push({ time, level, text });
  }, []);

  // Batched UI updates: 3,500 photos must not trigger 3,500 full React renders.
  useEffect(() => {
    const iv = window.setInterval(() => {
      if (logBufRef.current.length) {
        const chunk = logBufRef.current.splice(0, logBufRef.current.length);
        setLogs((prev) => [...prev.slice(-1500), ...chunk]);
      }
      if (recBufRef.current.size) {
        const upd = recBufRef.current;
        recBufRef.current = new Map();
        setRecords((prev) => {
          const c = prev.slice();
          const idx = new Map<string, number>();
          for (let i = 0; i < c.length; i++) idx.set(c[i].id, i);
          let changed = false;
          for (const [id, rec] of upd) {
            const i = idx.get(id);
            if (i !== undefined) {
              c[i] = rec;
              changed = true;
            }
          }
          return changed ? c : prev;
        });
      }
      const p = progBufRef.current;
      if (p) {
        progBufRef.current = null;
        setProgress(p);
        setFloatDone(p.done);
      }
      if (busyRef.current) setStatsTick((t) => t + 1);
    }, 150);
    return () => window.clearInterval(iv);
  }, []);

  useEffect(() => {
    let alive = true;
    fetch('/api/health')
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        if (alive && j) {
          setOcrMode(j.ocrMode);
          setOcrModeState(j.ocrMode === 'gpu' ? 'gpu' : 'api');
          setAiConfigured(Boolean(j.aiConfigured || j.gpuConfigured));
        }
      })
      .catch(() => {
        if (alive) {
          setOcrMode('api');
          setOcrModeState('api');
          setAiConfigured(false);
        }
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    return () => {
      for (const u of urlsRef.current) URL.revokeObjectURL(u);
    };
  }, []);

  const revokeUrls = () => {
    for (const u of urlsRef.current) {
      try {
        URL.revokeObjectURL(u);
      } catch {
        // ignore
      }
    }
    urlsRef.current = [];
  };

  /** Stop the active run (if any). Late results from the cancelled run are ignored. */
  const cancelActive = useCallback(() => {
    runIdRef.current += 1;
    if (busyRef.current) {
      busyRef.current = false;
      setBusy(false);
    }
  }, []);

  /** Stage 1: load the ZIP into the workspace and show its photos. Nothing is processed here. */
  const loadZipIntoWorkspace = useCallback(
    async (fileName: string, bytes: Uint8Array) => {
      const runId = ++runIdRef.current;
      if (busyRef.current) {
        busyRef.current = false;
        setBusy(false);
      }
      revokeUrls();
      overridesRef.current = new Map();
      aiBudgetRef.current = { used: 0, max: 0 };
      photosRef.current = [];
      logBufRef.current = [];
      recBufRef.current = new Map();
      progBufRef.current = null;
      resetTurboStats();
      setBenchInfo(null);
      setFloatDone(0);
      setRecords([]);
      setHasRun(false);
      setBatchStale(false);
      setEditingId(null);
      setLoadingZip(true);
      setZip({ name: fileName, bytes });
      setTab('workspace');
      setProgress({ done: 0, total: 0, stage: 'Reading ZIP…' });
      try {
        const photos = await loadZipPhotos(bytes);
        if (runIdRef.current !== runId) {
          for (const p of photos) URL.revokeObjectURL(p.beforeUrl);
          return;
        }
        photosRef.current = photos;
        for (const p of photos) urlsRef.current.push(p.beforeUrl);
        setRecords(photos.map((p) => makePendingRecord(p, doubleRule, editMethod)));
        setProgress({
          done: 0,
          total: photos.length,
          stage: photos.length ? `${photos.length} photo(s) loaded. Choose options, then press Process Batch.` : 'No JPEG photos found in this ZIP.',
        });
        log(
          'ok',
          `Loaded ${photos.length} photo(s) from ${fileName}. Nothing is processed yet — choose the sheet, rule and edit method, then press Process Batch.`,
        );
        if (photos.length > 0) prewarmOcr();
      } catch (err) {
        if (runIdRef.current === runId) {
          log('error', `Could not read ZIP: ${String(err)}`);
          setProgress({ done: 0, total: 0, stage: 'ZIP load failed' });
        }
      } finally {
        if (runIdRef.current === runId) setLoadingZip(false);
      }
    },
    [doubleRule, editMethod, log],
  );

  /** Stage 2: process the loaded photos, several at a time. Only runs when the user asks. */
  const startProcessing = useCallback(async () => {
    if (busyRef.current || loadingZip) return;
    const photos = photosRef.current;
    if (photos.length === 0) {
      log('warn', 'Load a ZIP with photos first.');
      return;
    }
    if (!excel) {
      log('warn', 'No correction sheet loaded. Photos are analysed, but no field will be updated.');
    }
    const runId = ++runIdRef.current;
    busyRef.current = true;
    setBusy(true);
    setHasRun(true);
    setBatchStale(false);
    setEditingId(null);
    recBufRef.current = new Map();
    progBufRef.current = null;
    resetTurboStats();
    startRef.current = performance.now();
    setStatsTick((t) => t + 1);
    setFloatDone(0);
    setProgress({ done: 0, total: photos.length, stage: 'Starting…' });
    setRecords(photos.map((p) => makePendingRecord(p, doubleRule, editMethod)));
    log(
      'info',
      `Processing ${photos.length} photo(s) with rule "${doubleRule}" and method "${editMethod}"${excel ? '' : ' (no sheet)'}…`,
    );
    try {
      const recs = await processBatch({
        zipBytes: zip?.bytes ?? new Uint8Array(),
        photos,
        excelRows: excel?.rows ?? [],
        doubleRule,
        editMethod,
        block: context.block,
        site: context.site,
        activity: context.activity,
        aiConfigured,
        aiBudget: aiBudgetRef.current,
        overrides: overridesRef.current,
        isCancelled: () => runIdRef.current !== runId,
        log,
        onProgress: (done, total, stage) => {
          if (runIdRef.current === runId) progBufRef.current = { done, total, stage };
        },
        onRecord: (rec) => {
          if (runIdRef.current !== runId) return;
          if (rec.afterUrl && rec.afterUrl !== rec.beforeUrl) urlsRef.current.push(rec.afterUrl);
          recBufRef.current.set(rec.id, rec);
        },
      });
      if (runIdRef.current !== runId) return;
      recBufRef.current = new Map();
      progBufRef.current = null;
      setRecords(recs);
      setProgress({ done: recs.length, total: recs.length, stage: 'Done' });
      setFloatDone(recs.length);
      const ms = Math.max(1, Math.round(performance.now() - startRef.current));
      setBenchInfo({ label: zip?.name ?? 'batch', ms, count: recs.length });
      const edited = recs.filter((r) => r.status === 'processed' && !r.byteIdentical).length;
      const kept = recs.filter((r) => r.byteIdentical).length;
      const failed = recs.filter((r) => r.status === 'failed').length;
      const rate = recs.length / (ms / 1000);
      log(
        'ok',
        `Batch complete in ${(ms / 1000).toFixed(2)} s (${rate.toFixed(2)} photo/s, 3,500 photos ≈ ${(3500 / rate / 60).toFixed(1)} min): ${recs.length} photo(s) · ${edited} edited · ${kept} kept byte-identical${failed ? ` · ${failed} failed` : ''}.`,
      );
      setStatsTick((t) => t + 1);
    } catch (err) {
      if (runIdRef.current === runId) log('error', `Batch failed: ${String(err)}`);
    } finally {
      if (runIdRef.current === runId) {
        busyRef.current = false;
        setBusy(false);
        setStatsTick((t) => t + 1);
      }
    }
  }, [aiConfigured, context, doubleRule, editMethod, excel, loadingZip, log, zip]);

  const handleCancel = () => {
    if (!busyRef.current) return;
    cancelActive();
    setProgress((p) => ({ ...p, stage: 'Cancelled' }));
    log('warn', 'Processing cancelled. Partial results stay on screen. Press Process Batch to run again.');
  };

  const handleZipFile = async (file: File) => {
    try {
      if (!/\.zip$/i.test(file.name) && file.type !== 'application/zip') {
        log('warn', `${file.name} does not look like a ZIP; trying anyway.`);
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      log('info', `Selected ZIP ${file.name} (${(bytes.length / 1024).toFixed(0)} KB). Loading photos…`);
      await loadZipIntoWorkspace(file.name, bytes);
    } catch (err) {
      log('error', `Could not read ZIP: ${String(err)}`);
    }
  };

  const handleExcelFile = async (file: File) => {
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const parsed = parseWorkbook(bytes);
      const sheetNames = listWorkbookSheets(bytes);
      const obj: ExcelState = { ...parsed, name: file.name, bytes, sheetNames };
      setExcel(obj);
      log(
        'info',
        `Loaded sheet ${file.name}: ${parsed.rows.length} row(s) from "${parsed.sheetName || 'sheet'}"` +
          (parsed.warnings.length ? ` · ${parsed.warnings.join('; ')}` : ''),
      );
      if (hasRun) {
        setBatchStale(true);
        log('info', 'Sheet changed. Press Re-process Batch to apply it.');
      }
    } catch (err) {
      log('error', `Could not read correction sheet: ${String(err)}`);
    }
  };

  const handleSheetChange = (sheetName: string) => {
    if (!excel) return;
    try {
      const parsed = parseWorkbook(excel.bytes, sheetName);
      setExcel({ ...parsed, name: excel.name, bytes: excel.bytes, sheetNames: excel.sheetNames });
      log('info', `Switched sheet to "${parsed.sheetName}": ${parsed.rows.length} row(s).`);
      if (hasRun) {
        setBatchStale(true);
        log('info', 'Sheet changed. Press Re-process Batch to apply it.');
      }
    } catch (err) {
      log('error', `Could not switch sheet: ${String(err)}`);
    }
  };

  const handleLoadDemo = async () => {
    if (busyRef.current || loadingZip || generatingDemo) return;
    setGeneratingDemo(true);
    setTab('workspace');
    log('info', 'Generating demo batch (6 canvas photos + correction sheet)…');
    try {
      const demo = await generateDemoBatch((t) => log('info', t));
      const parsed = parseWorkbook(demo.excelBytes);
      const sheetNames = listWorkbookSheets(demo.excelBytes);
      setExcel({
        ...parsed,
        name: 'fieldstamp-demo-corrections.xlsx',
        bytes: demo.excelBytes,
        sheetNames,
      });
      log('ok', `Demo batch ready: ${parsed.rows.length} correction rows, ${demo.paths.length} photos.`);
      await loadZipIntoWorkspace('fieldstamp-demo-batch.zip', demo.zipBytes);
    } catch (err) {
      log('error', `Demo generation failed: ${String(err)}`);
    } finally {
      setGeneratingDemo(false);
    }
  };

  // Benchmark: 4 copies of the demo batch (24 photos) with unique paths so OCR cache cannot help.
  const handleBenchmark = async () => {
    if (busyRef.current || loadingZip || generatingDemo) return;
    setGeneratingDemo(true);
    setTab('workspace');
    log('info', 'Building 24-photo benchmark ZIP (4 copies of the demo batch)…');
    try {
      const demo = await generateDemoBatch(() => undefined);
      const src = await JSZip.loadAsync(demo.zipBytes);
      const out = new JSZip();
      for (let k = 0; k < 4; k++) {
        const jobs: Promise<void>[] = [];
        src.forEach((p, f) => {
          if (f.dir) return;
          jobs.push(
            f.async('uint8array').then((b) => {
              out.file(`run${k}/${p}`, b);
            }),
          );
        });
        await Promise.all(jobs);
      }
      const bytes = await out.generateAsync({ type: 'uint8array' });
      const parsed = parseWorkbook(demo.excelBytes);
      setExcel({
        ...parsed,
        name: 'fieldstamp-demo-corrections.xlsx',
        bytes: demo.excelBytes,
        sheetNames: listWorkbookSheets(demo.excelBytes),
      });
      log('ok', 'Benchmark ready: 24 photos. Press Process Batch to measure throughput.');
      await loadZipIntoWorkspace('fieldstamp-bench-24.zip', bytes);
    } catch (err) {
      log('error', `Benchmark build failed: ${String(err)}`);
    } finally {
      setGeneratingDemo(false);
    }
  };

  const handleRuleChange = (rule: DoubleRule) => {
    setDoubleRule(rule);
    if (hasRun) setBatchStale(true);
  };

  const handleMethodChange = (method: EditMethod) => {
    setEditMethod(method);
    if (hasRun) setBatchStale(true);
  };

  const handleContextChange = (ctx: BatchContext) => {
    setContext(ctx);
    if (hasRun) setBatchStale(true);
  };

  const handleDownloadTemplate = () => {
    try {
      const bytes = buildSampleTemplate();
      downloadBytes(bytes, 'fieldstamp-correction-template.xlsx', XLSX_MIME);
      log('ok', 'Sample correction template downloaded.');
    } catch (err) {
      log('error', `Template failed: ${String(err)}`);
    }
  };

  const handleDownloadZip = async () => {
    if (!zip || exporting) return;
    setExporting(true);
    try {
      log('info', 'Building output ZIP (clone source, overwrite edited entries, attach flags-report.xlsx)…');
      const out = await exportBatchZip(zip.bytes, records);
      downloadBytes(out, 'fieldstamp-output.zip', 'application/zip');
      const edited = records.filter((r) => !r.byteIdentical && r.status === 'processed').length;
      log(
        'ok',
        `Downloaded fieldstamp-output.zip (${(out.length / 1024).toFixed(0)} KB): ${edited} edited photo(s), untouched entries byte-identical, flags-report.xlsx included.`,
      );
    } catch (err) {
      log('error', `Export failed: ${String(err)}`);
    } finally {
      setExporting(false);
    }
  };

  const handleDownloadPhoto = (record: PhotoRecord) => {
    const name = record.status === 'pending'
      ? record.filename
      : record.byteIdentical
        ? record.filename
        : record.outputPath.split('/').pop() || record.filename;
    downloadBytes(record.outputBytes, name, 'image/jpeg');
    log('info', `Downloaded ${name}${record.byteIdentical || record.status === 'pending' ? ' (original)' : ''}.`);
  };

  const handleApplyOverride = async (recordId: string, override: PhotoOverride) => {
    overridesRef.current.set(recordId, override);
    setEditingId(null);
    log(
      'info',
      `Applied editor settings for ${recordId} (method=${override.editMethod ?? editMethod}, keepOriginal=${String(override.keepOriginalOverride)}). Re-processing batch…`,
    );
    await startProcessing();
  };

  const hasBatch = !!zip && hasRun;
  const filtered = useMemo(
    () => records.filter((r) => matchesStatusFilter(r, filter)),
    [records, filter],
  );
  const editingRecord = useMemo(
    () => (editingId ? records.find((r) => r.id === editingId) ?? null : null),
    [editingId, records],
  );

  const editedCount = records.filter((r) => r.status === 'processed' && !r.byteIdentical).length;
  const keptCount = records.filter((r) => r.byteIdentical && r.status !== 'pending').length;
  const zipSummary = records.length > 0
    ? hasRun
      ? `${records.length} photo(s) · ${editedCount} edited · ${keptCount} kept`
      : `${records.length} photo(s) loaded · not processed`
    : null;
  const excelSummary = excel ? `${excel.rows.length} correction row(s) · ${excel.sheetName || 'sheet'}` : null;
  const canProcess = records.length > 0 && !busy && !loadingZip;

  // Live Turbo stats (re-evaluated on the 150 ms UI tick while a batch runs).
  void statsTick;
  const doneCount = busy ? floatDone : records.filter((r) => r.status !== 'pending').length;
  const elapsedMs = busy ? Math.max(1, performance.now() - startRef.current) : benchInfo?.ms ?? 0;
  const rate = elapsedMs > 0 && doneCount > 0 ? doneCount / (elapsedMs / 1000) : 0;
  const etaMin = rate > 0 ? 3500 / rate / 60 : 0;
  const callsAvoided = Math.max(0, turboStats.aiPhotosSent - turboStats.aiModelCalls) + turboStats.aiCacheHits;

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      {/* Sticky single-line header */}
      <header className="sticky top-0 z-40 border-b border-slate-200 bg-white/95 backdrop-blur">
        <div className="mx-auto flex h-14 max-w-[1500px] items-center gap-4 px-4">
          <div className="flex min-w-0 items-center gap-2">
            <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-blue-600 font-mono text-xs font-bold text-white">
              FS
            </span>
            <span className="whitespace-nowrap text-sm font-bold tracking-tight text-slate-800">
              FieldStamp <span className="font-semibold text-amber-600">Turbo</span>
            </span>
            <span className="whitespace-nowrap rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-amber-700">
              Experimental
            </span>
          </div>
          <nav className="flex items-center gap-1" aria-label="Main tabs">
            {(
              [
                ['workspace', 'Workspace'],
                ['flags', 'Flags'],
                ['excel', 'Excel'],
              ] as [Tab, string][]
            ).map(([t, lab]) => (
              <button
                key={t}
                type="button"
                onClick={() => setTab(t)}
                className={`rounded-lg px-3 py-1.5 text-sm font-medium transition ${
                  tab === t ? 'bg-blue-50 text-blue-700' : 'text-slate-500 hover:bg-slate-100 hover:text-slate-700'
                }`}
              >
                {lab}
              </button>
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-3">
            <span className="hidden items-center gap-1.5 text-[11px] text-slate-400 md:flex" title={`Server AI health (OCR mode: ${ocrMode})`}>
              <span className={`inline-block h-1.5 w-1.5 rounded-full ${aiConfigured ? 'bg-emerald-500' : 'bg-slate-300'}`} />
              AI {aiConfigured ? `ready (${ocrMode === 'gpu' ? 'GPU' : 'API'})` : 'off'}
            </span>
            {hasBatch ? (
              <button
                type="button"
                onClick={handleDownloadZip}
                disabled={busy || exporting}
                className="whitespace-nowrap rounded-lg bg-emerald-600 px-3.5 py-1.5 text-sm font-semibold text-white shadow-sm hover:bg-emerald-700 disabled:opacity-50"
              >
                {exporting ? 'Building ZIP…' : 'Download ZIP'}
              </button>
            ) : (
              <button
                type="button"
                onClick={handleLoadDemo}
                disabled={busy || loadingZip || generatingDemo}
                className="whitespace-nowrap rounded-lg bg-blue-600 px-3.5 py-1.5 text-sm font-semibold text-white shadow-sm hover:bg-blue-700 disabled:opacity-50"
              >
                {generatingDemo ? 'Generating…' : 'Load Demo Batch'}
              </button>
            )}
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-[1500px] space-y-4 px-4 py-5">
        {tab === 'workspace' && (
          <>
            <UploadStrip
              zipName={zip?.name ?? null}
              excelName={excel?.name ?? null}
              zipSummary={zipSummary}
              excelSummary={excelSummary}
              busy={busy}
              loadingZip={loadingZip}
              excelSheets={excel?.sheetNames ?? []}
              sheetName={excel?.sheetName ?? null}
              onZipFile={handleZipFile}
              onExcelFile={handleExcelFile}
              onSheetChange={handleSheetChange}
              onDownloadTemplate={handleDownloadTemplate}
              onLoadDemo={handleLoadDemo}
            />

            {/* Turbo speed panel */}
            <div className="rounded-xl border border-amber-200 bg-white p-3 shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="text-sm font-semibold text-slate-800">Turbo speed panel</span>
                  <span className="text-[11px] text-slate-500">
                    Target: 3,500 photos in 60 min (0.97 photo/s) · OCR pool up to 8 · batched AI OCR
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => void handleBenchmark()}
                  disabled={busy || loadingZip || generatingDemo}
                  title="Load 4 copies of the demo batch (24 photos) to measure throughput"
                  className="h-8 rounded-lg border border-amber-300 bg-amber-50 px-3 text-xs font-semibold text-amber-800 hover:bg-amber-100 disabled:opacity-50"
                >
                  {generatingDemo ? 'Generating…' : 'Run 24-photo benchmark'}
                </button>
              </div>
              <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
                {([
                  ['Throughput', rate > 0 ? `${rate.toFixed(2)} photo/s` : '—'],
                  ['Time for 3,500', etaMin > 0 ? `${etaMin.toFixed(1)} min` : '—'],
                  ['Processed', `${doneCount}/${records.length}`],
                  ['Elapsed', elapsedMs > 0 ? `${(elapsedMs / 1000).toFixed(2)} s` : '—'],
                  ['AI model calls', `${turboStats.aiModelCalls} (saved ${callsAvoided})`],
                  ['AI photos resolved', `${turboStats.aiPhotosResolved}`],
                  ['Local OCR runs', `${turboStats.ocrDone}`],
                  ['OCR cache hits', `${turboStats.ocrCacheHits}`],
                  ['OCR skipped (kept)', `${turboStats.skippedKeepOriginal}`],
                  ['AI cache hits', `${turboStats.aiCacheHits}`],
                ] as [string, string][]).map(([label, value]) => (
                  <div key={label} className="rounded-lg bg-slate-50 px-2.5 py-1.5">
                    <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">{label}</div>
                    <div className="text-sm font-semibold text-slate-800">{value}</div>
                  </div>
                ))}
              </div>
            </div>

            {/* Toolbar */}
            <div className="rounded-xl border border-slate-200 bg-white p-3 shadow-sm">
              <div className="flex flex-wrap items-end gap-x-5 gap-y-3">
                <Filters
                  records={records}
                  excelRows={excel?.rows ?? []}
                  context={context}
                  onChange={handleContextChange}
                  disabled={busy}
                />
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                    Double Watermark Rule
                  </span>
                  <select
                    value={doubleRule}
                    disabled={busy}
                    onChange={(e) => handleRuleChange(e.target.value as DoubleRule)}
                    className="h-9 rounded-lg border border-slate-200 bg-white px-2.5 text-sm text-slate-700 shadow-sm focus:border-blue-400 focus:outline-none focus:ring-2 focus:ring-blue-100 disabled:opacity-50"
                  >
                    {RULE_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="flex flex-col gap-1">
                  <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Edit Method</span>
                  <div className="inline-flex h-9 items-center rounded-lg border border-slate-200 bg-slate-50 p-0.5">
                    {(['surgical', 'full'] as EditMethod[]).map((m) => (
                      <button
                        key={m}
                        type="button"
                        disabled={busy}
                        onClick={() => handleMethodChange(m)}
                        title={
                          m === 'surgical'
                            ? 'Redraw only the value tokens that changed'
                            : 'Repaint the whole watermark card and rebuild every field'
                        }
                        className={`h-8 rounded-md px-3 text-xs font-semibold transition disabled:opacity-50 ${
                          editMethod === m ? 'bg-white text-blue-700 shadow-sm' : 'text-slate-500 hover:text-slate-700'
                        }`}
                      >
                        {m === 'surgical' ? 'Surgical' : 'Full Redraw'}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="ml-auto flex flex-col gap-1">
                  <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Process</span>
                  <div className="flex items-center gap-2">
                    {busy && (
                      <button
                        type="button"
                        onClick={handleCancel}
                        className="h-9 rounded-lg border border-rose-200 bg-rose-50 px-3 text-xs font-semibold text-rose-700 hover:bg-rose-100"
                      >
                        Cancel
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void startProcessing()}
                      disabled={!canProcess}
                      className="h-9 whitespace-nowrap rounded-lg bg-blue-600 px-4 text-sm font-semibold text-white shadow-sm hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {loadingZip
                        ? 'Loading ZIP…'
                        : busy
                          ? `Processing ${progress.done}/${progress.total}…`
                          : hasRun || batchStale
                            ? 'Re-process Batch'
                            : 'Process Batch'}
                    </button>
                  </div>
                </div>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500">
                <span>
                  {editMethod === 'surgical'
                    ? 'Surgical: redraw only the value tokens that changed. All other pixels stay untouched.'
                    : 'Full redraw: repaint the whole watermark card, rebuild every field, merge ACC + Elev, and keep extra lines.'}
                </span>
                {batchStale && !busy && (
                  <span className="font-semibold text-amber-600">Settings changed — press Re-process Batch to apply.</span>
                )}
              </div>
            </div>

            <StatusBar
              records={records}
              filter={filter}
              onFilter={setFilter}
              progress={progress}
              busy={busy}
            />

            <Gallery
              records={filtered}
              busy={busy}
              onOpen={(id) => setEditingId(id)}
              onDownload={handleDownloadPhoto}
            />

            <LogTerminal logs={logs} />
          </>
        )}

        {tab === 'flags' && (
          <>
            {records.length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-300 bg-white/70 px-6 py-12 text-center text-sm text-slate-500">
                Load a batch to see flags.
              </div>
            ) : (
              <FlagsTab records={records} />
            )}
            <LogTerminal logs={logs} />
          </>
        )}

        {tab === 'excel' && (
          <>
            <ExcelTab records={records} excel={excel} />
            <LogTerminal logs={logs} />
          </>
        )}

        <footer className="pb-4 pt-2 text-center text-[11px] text-slate-400">
          EXIF editing here is a derivative re-stamp: edited outputs are new files with updated metadata and watermark
          pixels. Original photos inside the source ZIP stay untouched.
        </footer>
      </main>

      {editingRecord && (
        <EditorModal
          key={editingRecord.id}
          record={editingRecord}
          aiConfigured={aiConfigured}
          onClose={() => setEditingId(null)}
          onApply={(override) => void handleApplyOverride(editingRecord.id, override)}
        />
      )}
    </div>
  );
}
