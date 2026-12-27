import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  DoubleRule,
  EditBox,
  EditMethod,
  Field,
  FieldActions,
  FieldMap,
  PhotoRecord,
  StyleChoice,
  StyleOptions,
  WatermarkCluster,
} from '../types';
import { FIELDS, FIELD_LABELS } from '../types';
import { reconcile, norm } from '../utils/reconcile';
import {
  renderEditorBlob,
  runAiOcrOnRecord,
  editorActionsFor,
  type EditorState,
  type PhotoOverride,
} from '../pipeline';

interface Props {
  record: PhotoRecord;
  aiConfigured: boolean;
  onClose: () => void;
  onApply: (override: PhotoOverride) => void;
}

type ViewMode = 'side-by-side' | 'split' | 'after-only';

const STYLE_OPTIONS: { value: StyleChoice; label: string }[] = [
  { value: 'auto', label: 'Auto (detect from card)' },
  { value: 'transparent', label: 'Transparent' },
  { value: 'semi-transparent', label: 'Semi-transparent' },
  { value: 'solid', label: 'Solid' },
  { value: 'clean-only', label: 'Clean only (remove, no text)' },
];

const RULE_OPTIONS: { value: DoubleRule; label: string }[] = [
  { value: 'remove-left-keep-right', label: 'Remove Left, Keep Right' },
  { value: 'keep-left-remove-right', label: 'Keep Left, Remove Right' },
  { value: 'edit-left-only', label: 'Edit Left Only' },
];

const ACTION_BADGE: Record<string, { label: string; cls: string }> = {
  update: { label: 'Update', cls: 'bg-blue-50 text-blue-700 border-blue-200' },
  'matched-unchanged': { label: 'Matched', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  'missing-in-excel': { label: 'Skipped', cls: 'bg-slate-100 text-slate-600 border-slate-200' },
  'issue-preserved': { label: 'Kept', cls: 'bg-amber-50 text-amber-700 border-amber-200' },
};

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

export default function EditorModal({ record, aiConfigured, onClose, onApply }: Props) {
  const [viewMode, setViewMode] = useState<ViewMode>('side-by-side');
  const [splitPos, setSplitPos] = useState(50);
  const [editMethod, setEditMethod] = useState<EditMethod>(record.editMethod);
  const [style, setStyle] = useState<StyleOptions>({ ...record.style });
  const [doubleRule, setDoubleRule] = useState<DoubleRule>(record.doubleRule);
  const [removeSecond, setRemoveSecond] = useState<boolean>(
    record.boxes.some((b) => b.kind === 'remove-wm') ||
      (record.hasDouble && record.doubleRule !== 'edit-left-only') ||
      record.hasDouble,
  );
  const [keepOriginal, setKeepOriginal] = useState<boolean>(
    record.keepOriginalOverride !== undefined
      ? record.keepOriginalOverride
      : record.phoneStorage,
  );
  const [boxes, setBoxes] = useState<EditBox[]>(() =>
    record.boxes.map((b) => ({ ...b, box: { ...b.box } })),
  );
  const [fields, setFields] = useState<FieldMap>(() => {
    const out: FieldMap = {};
    for (const f of FIELDS) {
      const base =
        record.actions[f] === 'update'
          ? record.final[f] ?? record.excel[f]
          : record.before[f] ?? record.final[f] ?? '';
      out[f] = base ?? '';
    }
    return out;
  });
  const [label, setLabel] = useState<string>(record.stampLabel ?? '');
  const [previewUrl, setPreviewUrl] = useState<string>(record.afterUrl);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [exifTags, setExifTags] = useState<string[]>(record.exifUpdatedTags);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiMessage, setAiMessage] = useState<string | null>(null);
  const [aiClusters, setAiClusters] = useState<WatermarkCluster[] | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const ownedUrlRef = useRef<string | null>(null);
  const imageWrapRef = useRef<HTMLDivElement | null>(null);

  const state: EditorState = useMemo(
    () => ({
      editMethod,
      style,
      doubleRule,
      removeSecond,
      keepOriginal,
      boxes,
      fields,
      label,
    }),
    [editMethod, style, doubleRule, removeSecond, keepOriginal, boxes, fields, label],
  );

  // Debounced live canvas preview.
  useEffect(() => {
    let cancelled = false;
    setPreviewBusy(true);
    setPreviewError(null);
    const timer = window.setTimeout(async () => {
      try {
        const res = await renderEditorBlob(record, state);
        if (cancelled) {
          URL.revokeObjectURL(res.blobUrl);
          return;
        }
        if (ownedUrlRef.current) URL.revokeObjectURL(ownedUrlRef.current);
        ownedUrlRef.current = res.blobUrl;
        setPreviewUrl(res.blobUrl);
        setExifTags(res.exifTags);
      } catch (err) {
        if (!cancelled) setPreviewError(String(err));
      } finally {
        if (!cancelled) setPreviewBusy(false);
      }
    }, 220);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [record, state]);

  useEffect(() => {
    return () => {
      if (ownedUrlRef.current) URL.revokeObjectURL(ownedUrlRef.current);
    };
  }, []);

  // Sync table actions.
  const baseActions: FieldActions = useMemo(
    () =>
      reconcile(record.before, record.excel, {
        phoneStorage: record.phoneStorage && keepOriginal,
        unmatched: !record.matched,
      }),
    [record, keepOriginal],
  );

  const tableActions = useMemo(() => {
    const out: FieldActions = { ...baseActions };
    const isPhoneKept = record.phoneStorage && keepOriginal;
    for (const f of FIELDS) {
      const v = (fields[f] ?? '').trim();
      const b = (record.before[f] ?? '').trim();
      const ex = (record.excel[f] ?? '').trim();
      if (!v) {
        if (out[f] === 'update') out[f] = 'missing-in-excel';
        continue;
      }
      if (norm(v) === norm(b)) {
        if (out[f] === 'update') out[f] = 'matched-unchanged';
        continue;
      }
      if (norm(v) === norm(ex)) {
        if (!isPhoneKept) out[f] = 'update';
        else if (out[f] === 'update') out[f] = 'issue-preserved';
        continue;
      }
      out[f] = isPhoneKept ? 'issue-preserved' : 'update';
    }
    return out;
  }, [baseActions, fields, record, keepOriginal]);

  const renderedActions = useMemo(
    () => editorActionsFor(record, state),
    [record, state],
  );

  const onFieldChange = (f: Field, value: string) => {
    setFields((prev) => ({ ...prev, [f]: value }));
    setNotice(null);
  };

  const syncFromExcel = () => {
    const next: FieldMap = {};
    for (const f of FIELDS) {
      const ex = record.excel[f];
      next[f] = ex != null && String(ex).trim() !== '' && !keepOriginal && record.matched
        ? String(ex)
        : record.before[f] ?? record.final[f] ?? '';
    }
    setFields(next);
    setNotice('Fields synced from the Excel correction sheet.');
  };

  const addBox = (kind: EditBox['kind']) => {
    const side = record.primarySide;
    const id = `${kind === 'new-stamp' ? 'stamp' : 'remove'}-extra-${Date.now()}`;
    const box =
      kind === 'new-stamp'
        ? { x: side === 'left' ? 0.06 : 0.62, y: 0.68, w: 0.3, h: 0.24 }
        : { x: side === 'left' ? 0.56 : 0.05, y: 0.68, w: 0.3, h: 0.24 };
    setBoxes((prev) => [...prev, { id, kind, box, side }]);
  };

  const removeBox = (id: string) => setBoxes((prev) => prev.filter((b) => b.id !== id));

  // Pointer drag / resize on the before image.
  const startDrag = (
    e: React.PointerEvent,
    box: EditBox,
    mode: 'move' | 'resize',
    handle?: string,
  ) => {
    e.preventDefault();
    e.stopPropagation();
    const wrap = imageWrapRef.current;
    if (!wrap) return;
    const rect = wrap.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const startX = e.clientX;
    const startY = e.clientY;
    const orig = { ...box.box };
    const move = (ev: PointerEvent) => {
      const dx = (ev.clientX - startX) / rect.width;
      const dy = (ev.clientY - startY) / rect.height;
      setBoxes((prev) =>
        prev.map((b) => {
          if (b.id !== box.id) return b;
          let nb = { ...orig };
          if (mode === 'move') {
            nb.x = Math.max(0, Math.min(1 - orig.w, orig.x + dx));
            nb.y = Math.max(0, Math.min(1 - orig.h, orig.y + dy));
          } else {
            let x1 = orig.x;
            let y1 = orig.y;
            let x2 = orig.x + orig.w;
            let y2 = orig.y + orig.h;
            if (handle?.includes('w')) x1 = Math.max(0, Math.min(x2 - 0.02, orig.x + dx));
            if (handle?.includes('e')) x2 = Math.min(1, Math.max(x1 + 0.02, orig.x + orig.w + dx));
            if (handle?.includes('n')) y1 = Math.max(0, Math.min(y2 - 0.02, orig.y + dy));
            if (handle?.includes('s')) y2 = Math.min(1, Math.max(y1 + 0.02, orig.y + orig.h + dy));
            nb = { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
          }
          return { ...b, box: nb };
        }),
      );
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const runAi = async () => {
    setAiBusy(true);
    setAiMessage(null);
    try {
      const clusters = await runAiOcrOnRecord(record);
      setAiClusters(clusters);
      if (clusters.length === 0) {
        setAiMessage('AI OCR returned no watermark clusters.');
      } else {
        // Fill empty fields from the AI result, keep operator values.
        setFields((prev) => {
          const next = { ...prev };
          for (const f of FIELDS) {
            if (!String(next[f] ?? '').trim()) {
              for (const c of clusters) {
                if (c.fields[f]) {
                  next[f] = c.fields[f];
                  break;
                }
              }
            }
          }
          return next;
        });
        setAiMessage(`AI OCR returned ${clusters.length} cluster(s). Empty fields were filled.`);
      }
    } catch (err) {
      setAiMessage(`AI OCR failed: ${String(err)}`);
    } finally {
      setAiBusy(false);
    }
  };

  const apply = () => {
    onApply({
      editMethod,
      style,
      doubleRule,
      keepOriginalOverride: keepOriginal,
      boxes,
      fieldOverrides: fields,
      stampLabel: label,
      removeSecond,
    });
  };

  const removedSides = (() => {
    if (!removeSecond) return [] as string[];
    if (doubleRule === 'remove-left-keep-right') return ['left'];
    if (doubleRule === 'keep-left-remove-right') return ['right'];
    return [];
  })();

  const boxOverlay = (key: string) => (
    <div key={key} className="pointer-events-none absolute inset-0">
      {boxes.map((b) => {
        const isNew = b.kind === 'new-stamp';
        return (
          <div
            key={b.id}
            onPointerDown={(e) => startDrag(e, b, 'move')}
            className={`pointer-events-auto absolute cursor-move select-none ${
              isNew
                ? 'border-2 border-blue-500 bg-blue-500/10 shadow-[0_0_0_1px_rgba(255,255,255,0.4)]'
                : 'border-2 border-dashed border-red-500 bg-red-500/10'
            }`}
            style={{
              left: `${b.box.x * 100}%`,
              top: `${b.box.y * 100}%`,
              width: `${b.box.w * 100}%`,
              height: `${b.box.h * 100}%`,
            }}
            title={`${isNew ? 'New Stamp' : 'Remove WM'} — drag to move, corners to resize`}
          >
            <span
              className={`absolute left-0 top-0 -translate-y-full whitespace-nowrap rounded-t px-1.5 py-0.5 text-[10px] font-semibold text-white ${
                isNew ? 'bg-blue-600' : 'bg-red-600'
              }`}
            >
              {isNew ? 'New Stamp' : 'Remove WM'}
            </span>
            <button
              type="button"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => removeBox(b.id)}
              className="absolute -right-2 -top-2 flex h-4 w-4 items-center justify-center rounded-full bg-white text-[10px] font-bold text-slate-600 shadow ring-1 ring-slate-300 hover:text-red-600"
              title="Delete box"
            >
              ×
            </button>
            {(['nw', 'ne', 'sw', 'se'] as const).map((h) => (
              <span
                key={h}
                onPointerDown={(e) => startDrag(e, b, 'resize', h)}
                className={`absolute h-2.5 w-2.5 rounded-sm border border-slate-500 bg-white ${
                  h === 'nw'
                    ? '-left-1.5 -top-1.5 cursor-nwse-resize'
                    : h === 'ne'
                      ? '-right-1.5 -top-1.5 cursor-nesw-resize'
                      : h === 'sw'
                        ? '-bottom-1.5 -left-1.5 cursor-nesw-resize'
                        : '-bottom-1.5 -right-1.5 cursor-nwse-resize'
                }`}
              />
            ))}
          </div>
        );
      })}
    </div>
  );

  const exifLine =
    exifTags.length > 0
      ? `EXIF tags written to the output: ${exifTags.join(', ')}`
      : 'No EXIF tags are changed for the current settings.';

  const inputCls =
    'w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 font-mono text-xs tabular-nums text-slate-800 shadow-sm focus:border-blue-400 focus:outline-none focus:ring-2 focus:ring-blue-100';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-2 sm:p-4" role="dialog" aria-modal="true">
      <div className="flex max-h-[96vh] w-full max-w-[1440px] flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-slate-200 px-4 py-3">
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold text-slate-800">{record.filename}</h2>
            <p className="truncate font-mono text-[11px] text-slate-400">{record.originalPath}</p>
          </div>
          <div className="flex items-center gap-2">
            <span className="hidden rounded-full bg-slate-100 px-2.5 py-1 font-mono text-[11px] text-slate-600 sm:inline">
              {record.width}×{record.height}
            </span>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-200 px-3 py-1.5 text-sm font-medium text-slate-600 hover:bg-slate-50"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={apply}
              className="rounded-lg bg-blue-600 px-3.5 py-1.5 text-sm font-semibold text-white shadow-sm hover:bg-blue-700"
            >
              Apply &amp; Close
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="grid min-h-0 flex-1 gap-4 overflow-y-auto p-4 lg:grid-cols-[minmax(0,1fr)_360px]">
          {/* Left column */}
          <div className="min-w-0 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5">
                {(
                  [
                    ['side-by-side', 'Side-by-Side'],
                    ['split', 'Split Slider'],
                    ['after-only', 'After Only'],
                  ] as [ViewMode, string][]
                ).map(([m, lab]) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setViewMode(m)}
                    className={`rounded-md px-3 py-1.5 text-xs font-semibold transition ${
                      viewMode === m ? 'bg-white text-blue-700 shadow-sm' : 'text-slate-500 hover:text-slate-700'
                    }`}
                  >
                    {lab}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-2">
                {previewBusy && <span className="text-[11px] font-medium text-blue-600">Rendering preview…</span>}
                <button
                  type="button"
                  onClick={() => addBox('new-stamp')}
                  className="rounded-lg border border-blue-200 bg-blue-50 px-2.5 py-1 text-xs font-semibold text-blue-700 hover:bg-blue-100"
                >
                  + New Stamp box
                </button>
                <button
                  type="button"
                  onClick={() => addBox('remove-wm')}
                  className="rounded-lg border border-red-200 bg-red-50 px-2.5 py-1 text-xs font-semibold text-red-700 hover:bg-red-100"
                >
                  + Remove WM box
                </button>
              </div>
            </div>

            {previewError && (
              <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                Preview error: {previewError}
              </div>
            )}

            {/* View modes */}
            {viewMode === 'side-by-side' && (
              <div className="grid gap-3 md:grid-cols-2">
                <div className="min-w-0">
                  <div className="mb-1 truncate text-xs font-medium text-slate-500">
                    Original · {record.filename} · {record.width}×{record.height}
                  </div>
                  <div ref={imageWrapRef} className="relative overflow-hidden rounded-lg border border-slate-200 bg-slate-900">
                    <img src={record.beforeUrl} alt="Original" className="block h-auto w-full select-none" draggable={false} />
                    {boxOverlay('before')}
                  </div>
                  <p className="mt-1 text-[11px] text-slate-400">
                    Drag boxes to move · corner handles resize · blue = New Stamp, red dashed = Remove WM
                  </p>
                </div>
                <div className="min-w-0">
                  <div className="mb-1 truncate text-xs font-medium text-slate-500">
                    After · live preview{previewBusy ? ' · rendering…' : ''}
                  </div>
                  <div className="relative overflow-hidden rounded-lg border border-slate-200 bg-slate-900">
                    <img src={previewUrl} alt="After" className="block h-auto w-full select-none" draggable={false} />
                  </div>
                  <p className="mt-1 text-[11px] text-slate-400">
                    {recordsSummary(record, keepOriginal, removedSides, tableActions)}
                  </p>
                </div>
              </div>
            )}

            {viewMode === 'split' && (
              <div>
                <div className="mb-1 text-xs font-medium text-slate-500">
                  Split slider · drag to compare Original (left) and After (right)
                </div>
                <div className="relative overflow-hidden rounded-lg border border-slate-200 bg-slate-900">
                  <img src={previewUrl} alt="After" className="block h-auto w-full select-none" draggable={false} />
                  <img
                    src={record.beforeUrl}
                    alt="Original"
                    className="pointer-events-none absolute inset-0 h-full w-full select-none object-cover"
                    style={{ clipPath: `inset(0 ${100 - splitPos}% 0 0)` }}
                    draggable={false}
                  />
                  <div
                    className="pointer-events-none absolute inset-y-0 w-0.5 bg-white/90 shadow"
                    style={{ left: `${splitPos}%` }}
                  />
                  <span className="absolute left-2 top-2 rounded bg-black/60 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                    ORIGINAL
                  </span>
                  <span className="absolute right-2 top-2 rounded bg-blue-600/85 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                    AFTER
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={splitPos}
                  onChange={(e) => setSplitPos(Number(e.target.value))}
                  className="mt-2 w-full accent-blue-600"
                  aria-label="Split position"
                />
              </div>
            )}

            {viewMode === 'after-only' && (
              <div>
                <div className="mb-1 text-xs font-medium text-slate-500">After · live preview{previewBusy ? ' · rendering…' : ''}</div>
                <div className="overflow-hidden rounded-lg border border-slate-200 bg-slate-900">
                  <img src={previewUrl} alt="After" className="block h-auto w-full select-none" draggable={false} />
                </div>
              </div>
            )}

            {/* EXIF banner */}
            <div className="flex items-start gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2">
              <span className="mt-0.5 inline-block h-2 w-2 shrink-0 rounded-full bg-blue-500" />
              <span className="font-mono text-[11px] leading-5 text-slate-600">{exifLine}</span>
            </div>

            {/* Field-by-field sync table */}
            <div className="overflow-hidden rounded-xl border border-slate-200">
              <table className="min-w-full divide-y divide-slate-200 text-xs">
                <thead className="bg-slate-50 text-left text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                  <tr>
                    <th className="px-3 py-2">Field</th>
                    <th className="px-3 py-2">Original</th>
                    <th className="px-3 py-2">Excel</th>
                    <th className="px-3 py-2">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {FIELDS.map((f) => {
                    const act = tableActions[f];
                    const badge = ACTION_BADGE[act];
                    return (
                      <tr key={f} className={act === 'update' ? 'bg-blue-50/40' : ''}>
                        <td className="px-3 py-1.5 font-medium text-slate-700">{FIELD_LABELS[f]}</td>
                        <td className="px-3 py-1.5 font-mono tabular-nums text-slate-700">
                          {record.before[f] ?? '—'}
                        </td>
                        <td className="px-3 py-1.5 font-mono tabular-nums text-slate-700">
                          {record.excel[f] ?? '—'}
                        </td>
                        <td className="px-3 py-1.5">
                          <span className={`inline-block rounded border px-1.5 py-0.5 text-[10px] font-semibold ${badge.cls}`}>
                            {badge.label}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* Right inspector */}
          <aside className="space-y-4">
            {notice && (
              <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-medium text-emerald-800">
                {notice}
              </div>
            )}

            {/* Local OCR */}
            <section className="rounded-xl border border-slate-200 p-3">
              <div className="flex items-center justify-between">
                <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Local OCR</h3>
                <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-600">
                  {record.ocrEngine}
                  {record.ocrExact ? ' · exact' : ''}
                </span>
              </div>
              <div className="mt-2 flex flex-wrap gap-1">
                {record.clusters.length === 0 ? (
                  <span className="text-[11px] text-slate-400">No clusters detected.</span>
                ) : (
                  record.clusters.map((c, i) => (
                    <span
                      key={i}
                      className="rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 font-mono text-[10px] text-slate-600"
                      title={c.rawText}
                    >
                      {c.side} · {c.engine ?? 'local'} · {FIELDS.filter((f) => c.fields[f]).length}/7
                    </span>
                  ))
                )}
              </div>
              <pre className="mt-2 max-h-24 overflow-y-auto whitespace-pre-wrap break-words rounded bg-slate-50 p-2 font-mono text-[10px] leading-4 text-slate-600">
                {record.ocrRawText || 'No OCR text.'}
              </pre>
            </section>

            {/* AI OCR */}
            <section className="rounded-xl border border-slate-200 p-3">
              <div className="flex items-center justify-between">
                <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">AI OCR</h3>
                <button
                  type="button"
                  disabled={!aiConfigured || aiBusy}
                  onClick={runAi}
                  className="rounded-lg border border-fuchsia-200 bg-fuchsia-50 px-2.5 py-1 text-xs font-semibold text-fuchsia-700 hover:bg-fuchsia-100 disabled:cursor-not-allowed disabled:opacity-50"
                  title={aiConfigured ? 'Send the bottom 45% band to the OCR service' : 'Server has no OCR service configured (Gemini API key or GPU endpoint)'}
                >
                  {aiBusy ? 'Running…' : 'Run AI OCR'}
                </button>
              </div>
              {!aiConfigured && (
                <p className="mt-1.5 text-[11px] text-slate-400">
                  Server OCR is not configured. Set GEMINI_API_KEY, or set OCR_MODE=gpu with GPU_BASE_URL in .env, then restart the API server.
                </p>
              )}
              {aiMessage && <p className="mt-1.5 text-[11px] text-slate-600">{aiMessage}</p>}
              {aiClusters && aiClusters.length > 0 && (
                <div className="mt-2 space-y-1">
                  {aiClusters.map((c, i) => (
                    <div key={i} className="rounded border border-fuchsia-100 bg-fuchsia-50/50 px-2 py-1 text-[10px] text-slate-600">
                      <span className="font-mono font-semibold text-fuchsia-700">{c.side}</span>{' '}
                      {FIELDS.filter((f) => c.fields[f]).map((f) => `${f}=${c.fields[f]}`).join(' · ') || 'no fields'}
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* Keep original / phone storage */}
            <section className="rounded-xl border border-slate-200 p-3">
              <label className="flex items-center justify-between gap-3">
                <span className="text-xs font-semibold text-slate-700">Keep Original (Phone Storage)</span>
                <input
                  type="checkbox"
                  checked={keepOriginal}
                  onChange={(e) => setKeepOriginal(e.target.checked)}
                  className="h-4 w-4 accent-emerald-600"
                />
              </label>
              <p className="mt-1 text-[11px] text-slate-500">
                {record.phoneStorage
                  ? record.phoneReasons.join('; ') || 'Flagged as phone storage.'
                  : 'Not flagged. Turn on to force this photo to stay byte-identical.'}
              </p>
              {record.phoneStorage && keepOriginal && (
                <p className="mt-1 text-[11px] font-medium text-emerald-700">Output stays byte-identical to the original.</p>
              )}
              {record.phoneStorage && !keepOriginal && (
                <p className="mt-1 text-[11px] font-medium text-amber-700">Toggle cleared: edits are allowed for this photo.</p>
              )}
            </section>

            {/* Remove second watermark */}
            <section className="rounded-xl border border-slate-200 p-3">
              <label className="flex items-center justify-between gap-3">
                <span className="text-xs font-semibold text-slate-700">Remove Second Watermark</span>
                <input
                  type="checkbox"
                  checked={removeSecond}
                  onChange={(e) => setRemoveSecond(e.target.checked)}
                  className="h-4 w-4 accent-blue-600"
                />
              </label>
              <label className="mt-2 block">
                <span className="text-[11px] font-medium text-slate-500">Side rule</span>
                <select
                  value={doubleRule}
                  onChange={(e) => setDoubleRule(e.target.value as DoubleRule)}
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs text-slate-700"
                >
                  {RULE_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </label>
              <div className="mt-2 flex items-center justify-between">
                <span className="text-[11px] text-slate-500">
                  {record.hasDouble
                    ? `Double watermark detected${removedSides.length ? ` · removing ${removedSides[0]}` : ''}`
                    : 'Single / no second watermark'}
                </span>
                <button
                  type="button"
                  onClick={syncFromExcel}
                  className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                >
                  Sync from Excel
                </button>
              </div>
            </section>

            {/* Field inputs */}
            <section className="rounded-xl border border-slate-200 p-3">
              <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Watermark fields</h3>
              <div className="mt-2 space-y-2">
                <label className="block">
                  <span className="text-[11px] font-medium text-slate-500">Label</span>
                  <input
                    type="text"
                    value={label}
                    onChange={(e) => setLabel(e.target.value)}
                    placeholder="e.g. Block A · Site 1"
                    className="mt-0.5 w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-800 shadow-sm focus:border-blue-400 focus:outline-none focus:ring-2 focus:ring-blue-100"
                  />
                </label>
                {FIELDS.map((f) => (
                  <label key={f} className="block">
                    <span className="text-[11px] font-medium text-slate-500">{FIELD_LABELS[f]}</span>
                    <input
                      type="text"
                      value={fields[f] ?? ''}
                      onChange={(e) => onFieldChange(f, e.target.value)}
                      className={`mt-0.5 ${f === 'note' ? inputCls.replace('font-mono ', '') : inputCls}`}
                      placeholder={record.excel[f] ?? '—'}
                    />
                  </label>
                ))}
              </div>
            </section>

            {/* Method & style */}
            <section className="rounded-xl border border-slate-200 p-3 space-y-3">
              <div>
                <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Edit Method</h3>
                <div className="mt-1.5 inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5">
                  {(['surgical', 'full'] as EditMethod[]).map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setEditMethod(m)}
                      className={`rounded-md px-3 py-1 text-xs font-semibold capitalize ${
                        editMethod === m ? 'bg-white text-blue-700 shadow-sm' : 'text-slate-500'
                      }`}
                    >
                      {m === 'surgical' ? 'Surgical' : 'Full Redraw'}
                    </button>
                  ))}
                </div>
                <p className="mt-1 text-[11px] text-slate-400">
                  {editMethod === 'surgical'
                    ? 'Only differing value tokens are redrawn; other pixels stay untouched.'
                    : 'The card is inpainted and every field is rebuilt from the final values.'}
                </p>
              </div>
              <label className="block">
                <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Background &amp; Style</span>
                <select
                  value={style.backgroundStyle}
                  onChange={(e) => setStyle((s) => ({ ...s, backgroundStyle: e.target.value as StyleChoice }))}
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs text-slate-700"
                >
                  {STYLE_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block">
                <span className="flex items-center justify-between text-[11px] font-medium text-slate-500">
                  Text Size <span className="font-mono tabular-nums">{Math.round(style.fontScale * 100)}%</span>
                </span>
                <input
                  type="range"
                  min={60}
                  max={180}
                  step={5}
                  value={Math.round(style.fontScale * 100)}
                  onChange={(e) => setStyle((s) => ({ ...s, fontScale: Number(e.target.value) / 100 }))}
                  className="mt-1 w-full accent-blue-600"
                />
              </label>
              <label className="block">
                <span className="flex items-center justify-between text-[11px] font-medium text-slate-500">
                  Box Opacity <span className="font-mono tabular-nums">{Math.round(style.boxOpacity * 100)}%</span>
                </span>
                <input
                  type="range"
                  min={0}
                  max={100}
                  step={5}
                  value={Math.round(style.boxOpacity * 100)}
                  onChange={(e) => setStyle((s) => ({ ...s, boxOpacity: Number(e.target.value) / 100 }))}
                  className="mt-1 w-full accent-blue-600"
                />
              </label>
            </section>
          </aside>
        </div>
      </div>
    </div>
  );
}

function recordsSummary(
  record: PhotoRecord,
  keepOriginal: boolean,
  removedSides: string[],
  actions: FieldActions,
): string {
  if (keepOriginal) return 'Keep original is on: the output equals the input bytes.';
  const parts: string[] = [];
  const updates = FIELDS.filter((f) => actions[f] === 'update');
  if (updates.length) parts.push(`updating ${updates.join(', ')}`);
  if (removedSides.length) parts.push(`removing ${removedSides.join(' + ')} watermark card`);
  if (!parts.length) parts.push('no changes (byte-identical)');
  void record;
  return `Preview: ${parts.join(' · ')}.`;
}
