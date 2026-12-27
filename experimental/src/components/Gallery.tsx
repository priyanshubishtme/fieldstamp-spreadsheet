import { useState } from 'react';
import type { DiffState, Field, FieldMap, PhotoRecord } from '../types';

interface Props {
  records: PhotoRecord[];
  busy: boolean;
  onOpen: (id: string) => void;
  onDownload: (record: PhotoRecord) => void;
}

interface DiffRowDef {
  label: string;
  fields: Field[];
}

const DIFF_ROWS: DiffRowDef[] = [
  { label: 'Date', fields: ['date'] },
  { label: 'Time', fields: ['time'] },
  { label: 'GPS', fields: ['latitude', 'longitude'] },
  { label: 'ACC', fields: ['accuracy'] },
  { label: 'Elev', fields: ['elevation'] },
];

function groupState(r: PhotoRecord, fields: Field[]): DiffState {
  const acts = fields.map((f) => r.actions[f]);
  if (acts.some((a) => a === 'update')) return 'updated';
  if (acts.some((a) => a === 'issue-preserved')) return 'kept';
  if (acts.some((a) => a === 'missing-in-excel')) return 'kept (blank)';
  return 'unchanged';
}

function stateBadge(s: DiffState): string {
  switch (s) {
    case 'updated':
      return 'bg-blue-50 text-blue-700 border-blue-200';
    case 'unchanged':
      return 'bg-slate-50 text-slate-500 border-slate-200';
    case 'kept (blank)':
      return 'bg-amber-50 text-amber-700 border-amber-200';
    default:
      return 'bg-slate-50 text-slate-600 border-slate-300';
  }
}

function joinFields(r: PhotoRecord, map: FieldMap, fields: Field[]): string {
  if (fields.length === 2) {
    const a = map[fields[0]];
    const b = map[fields[1]];
    if (!a && !b) return '—';
    return `${a ?? '—'}, ${b ?? '—'}`;
  }
  const v = map[fields[0]];
  return v == null || v === '' ? '—' : v;
}

function statusLabel(r: PhotoRecord): { text: string; cls: string } {
  if (r.status === 'failed') return { text: 'Failed', cls: 'text-rose-700 bg-rose-50 border-rose-200' };
  if (r.status === 'pending') return { text: 'Pending', cls: 'text-slate-600 bg-slate-100 border-slate-200' };
  if (r.byteIdentical) return { text: 'Kept original', cls: 'text-emerald-700 bg-emerald-50 border-emerald-200' };
  return { text: 'Edited', cls: 'text-blue-700 bg-blue-50 border-blue-200' };
}

export default function Gallery({ records, busy, onOpen, onDownload }: Props) {
  const [preview, setPreview] = useState<{ url: string; filename: string } | null>(null);
  // Large batches (3,500 photos) stay responsive: only a slice of cards is in the DOM.
  const [visible, setVisible] = useState(24);

  if (records.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-slate-300 bg-white/70 px-6 py-14 text-center">
        <div className="text-sm font-semibold text-slate-700">No photos to show</div>
        <p className="mt-1 text-xs text-slate-500">
          Upload a photos ZIP and a correction sheet, or load the demo batch. Change the status filter to see more.
        </p>
      </div>
    );
  }

  const shown = records.slice(0, visible);
  const remaining = records.length - shown.length;

  return (
    <>
      {records.length > visible && (
        <div className="flex px-1 text-[11px] text-slate-500">
          Showing {shown.length.toLocaleString()} of {records.length.toLocaleString()} photo cards to keep the page fast.
        </div>
      )}
      <div className="grid gap-4 lg:grid-cols-2 xl:grid-cols-3">
        {shown.map((r) => {
          const st = statusLabel(r);
          const pending = r.status === 'pending';
          const flagCodes = new Set(r.flags.map((f) => f.code));
          return (
            <article key={r.id} className="flex flex-col rounded-xl border border-slate-200 bg-white shadow-sm">
              {/* Unboxed status header */}
              <div className="flex items-start justify-between gap-2 px-4 pt-3 pb-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${st.cls}`}>
                      {st.text}
                    </span>
                    {!pending &&
                      (r.matched ? (
                        <span className="text-[10px] font-medium text-slate-400" title={`Matched by ${r.matchType}`}>
                          {r.matchType} {r.matchScore != null && r.matchScore < 1 ? `· ${(r.matchScore * 100).toFixed(0)}%` : ''}
                        </span>
                      ) : (
                        <span className="text-[10px] font-semibold text-amber-600">Unmatched</span>
                      ))}
                  </div>
                  <h3 className="mt-1 truncate text-sm font-semibold text-slate-800" title={r.originalPath}>
                    {r.filename}
                  </h3>
                  <div className="truncate font-mono text-[11px] text-slate-400" title={r.originalPath}>
                    {r.originalPath}
                  </div>
                </div>
                <div className="flex shrink-0 flex-wrap justify-end gap-1">
                  {flagCodes.has('DOUBLE_WATERMARK') && (
                    <span className="rounded bg-violet-50 px-1.5 py-0.5 text-[10px] font-semibold text-violet-700">2×WM</span>
                  )}
                  {flagCodes.has('PHONE_STORAGE') && (
                    <span className="rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700">PHONE</span>
                  )}
                  {flagCodes.has('GPS_MISMATCH') && (
                    <span className="rounded bg-sky-50 px-1.5 py-0.5 text-[10px] font-semibold text-sky-700">GPS≠</span>
                  )}
                  {flagCodes.has('OCR_FALLBACK') && (
                    <span className="rounded bg-rose-50 px-1.5 py-0.5 text-[10px] font-semibold text-rose-700">FALLBACK</span>
                  )}
                  {flagCodes.has('AI_OCR') && (
                    <span className="rounded bg-fuchsia-50 px-1.5 py-0.5 text-[10px] font-semibold text-fuchsia-700">AI</span>
                  )}
                </div>
              </div>

              {/* Clickable before/after thumbnail pair */}
              <button
                type="button"
                onClick={() => (pending ? setPreview({ url: r.beforeUrl, filename: r.filename }) : onOpen(r.id))}
                className="group relative mx-4 grid grid-cols-2 gap-1.5 overflow-hidden rounded-lg border border-slate-200 bg-slate-100 text-left focus:outline-none focus:ring-2 focus:ring-blue-300"
                title={pending ? 'Preview original' : 'Open Edit & Compare'}
              >
                <div className="relative aspect-[4/3] overflow-hidden bg-slate-900">
                  <img src={r.beforeUrl} alt={`${r.filename} before`} className="h-full w-full object-cover" loading="lazy" decoding="async" />
                  <span className="absolute left-1.5 top-1.5 rounded bg-black/60 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                    BEFORE
                  </span>
                </div>
                <div className="relative aspect-[4/3] overflow-hidden bg-slate-900">
                  {pending ? (
                    <div className="flex h-full w-full flex-col items-center justify-center gap-1 px-2 text-center text-[11px] font-medium text-slate-400">
                      {busy ? (
                        <>
                          <span className="inline-block h-5 w-5 animate-spin rounded-full border-2 border-slate-600 border-t-blue-400" />
                          <span>Processing…</span>
                        </>
                      ) : (
                        <>
                          <span className="text-slate-300">Not processed</span>
                          <span className="text-[10px] text-slate-500">Click to preview original</span>
                        </>
                      )}
                    </div>
                  ) : (
                    <>
                      <img src={r.afterUrl} alt={`${r.filename} after`} className="h-full w-full object-cover" loading="lazy" decoding="async" />
                      <span className="absolute left-1.5 top-1.5 rounded bg-blue-600/85 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                        AFTER
                      </span>
                      {r.byteIdentical && (
                        <span className="absolute right-1.5 top-1.5 rounded bg-emerald-600/90 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                          IDENTICAL
                        </span>
                      )}
                    </>
                  )}
                </div>
                <span className="pointer-events-none absolute inset-0 flex items-center justify-center bg-slate-900/0 opacity-0 transition group-hover:bg-slate-900/25 group-hover:opacity-100">
                  <span className="rounded-lg bg-white/95 px-3 py-1.5 text-xs font-semibold text-slate-800 shadow">
                    {pending ? 'Preview Original' : 'Edit & Compare'}
                  </span>
                </span>
              </button>

              {/* Diff rows */}
              <div className="mt-3 space-y-1 px-4">
                {pending ? (
                  <div className="py-1 text-xs text-slate-400">Waiting for processing.</div>
                ) : (
                  DIFF_ROWS.map((row) => {
                    const stt = groupState(r, row.fields);
                    const shown = stt === 'updated' ? joinFields(r, r.final, row.fields) : joinFields(r, r.before, row.fields);
                    return (
                      <div key={row.label} className="flex items-center gap-2 text-xs">
                        <span className="w-9 shrink-0 font-semibold text-slate-500">{row.label}</span>
                        <span
                          className={`min-w-0 flex-1 truncate font-mono tabular-nums ${
                            stt === 'updated' ? 'font-semibold text-blue-700' : 'text-slate-700'
                          }`}
                          title={shown}
                        >
                          {shown}
                        </span>
                        <span className={`shrink-0 rounded border px-1.5 py-0.5 font-mono text-[10px] ${stateBadge(stt)}`}>
                          {stt}
                        </span>
                      </div>
                    );
                  })
                )}
                {r.error && <div className="pt-1 text-[11px] text-rose-600">{r.error}</div>}
              </div>

              {/* Footer actions */}
              <div className="mt-auto flex items-center gap-2 px-4 pb-4 pt-3">
                {pending ? (
                  <button
                    type="button"
                    onClick={() => setPreview({ url: r.beforeUrl, filename: r.filename })}
                    className="flex-1 rounded-lg border border-blue-200 bg-blue-50 px-3 py-1.5 text-sm font-semibold text-blue-700 hover:bg-blue-100"
                  >
                    Preview Original
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => onOpen(r.id)}
                    className="flex-1 rounded-lg bg-blue-600 px-3 py-1.5 text-sm font-semibold text-white shadow-sm hover:bg-blue-700"
                  >
                    Edit &amp; Compare
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onDownload(r)}
                  className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50"
                >
                  Download
                </button>
              </div>
            </article>
          );
        })}
      </div>

      {(remaining > 0 || visible > 24) && (
        <div className="flex flex-wrap items-center justify-center gap-2">
          {remaining > 0 && (
            <button
              type="button"
              onClick={() => setVisible((v) => v + 48)}
              className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              Show 48 more ({remaining.toLocaleString()} left)
            </button>
          )}
          {remaining > 0 && (
            <button
              type="button"
              onClick={() => setVisible(records.length)}
              className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-sm font-medium text-slate-500 hover:bg-slate-50"
              title="Render every card (slow for very large batches)"
            >
              Show all
            </button>
          )}
          {visible > 24 && (
            <button
              type="button"
              onClick={() => setVisible(24)}
              className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-sm font-medium text-slate-500 hover:bg-slate-50"
            >
              Collapse to 24
            </button>
          )}
        </div>
      )}

      {preview && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/80 p-4"
          role="dialog"
          aria-modal="true"
          onClick={() => setPreview(null)}
        >
          <div
            className="flex max-h-full w-full max-w-5xl flex-col overflow-hidden rounded-xl bg-white shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-3 border-b border-slate-200 px-4 py-3">
              <div className="min-w-0">
                <div className="truncate text-sm font-semibold text-slate-800">{preview.filename}</div>
                <div className="text-[11px] text-slate-500">Original photo from the ZIP. Not processed yet.</div>
              </div>
              <button
                type="button"
                onClick={() => setPreview(null)}
                className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50"
              >
                Close
              </button>
            </div>
            <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-slate-950 p-3">
              <img src={preview.url} alt={preview.filename} className="max-h-[75vh] max-w-full object-contain" />
            </div>
          </div>
        </div>
      )}
    </>
  );
}
