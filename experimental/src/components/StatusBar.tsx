import type { PhotoRecord, StatusFilter } from '../types';
import { batchStats } from '../utils/flagsReport';

interface Props {
  records: PhotoRecord[];
  filter: StatusFilter;
  onFilter: (f: StatusFilter) => void;
  progress: { done: number; total: number; stage: string };
  busy: boolean;
}

const FILTERS: { key: StatusFilter; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'edited', label: 'Edited' },
  { key: 'double', label: 'Double WM' },
  { key: 'phone', label: 'Phone Original' },
  { key: 'pending', label: 'Pending' },
];

export default function StatusBar({ records, filter, onFilter, progress, busy }: Props) {
  const stats = batchStats(records);
  const pct = progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : busy ? 5 : 0;

  const chips: { label: string; value: number; cls: string }[] = [
    { label: 'Total', value: stats.total, cls: 'bg-slate-100 text-slate-700' },
    { label: 'Edited', value: stats.edited, cls: 'bg-blue-50 text-blue-700' },
    { label: 'Double WM', value: stats.doubleWm, cls: 'bg-violet-50 text-violet-700' },
    { label: 'Kept Orig', value: stats.keptOriginal, cls: 'bg-emerald-50 text-emerald-700' },
    { label: 'Failed', value: stats.failed, cls: stats.failed > 0 ? 'bg-rose-50 text-rose-700' : 'bg-slate-100 text-slate-500' },
  ];

  return (
    <div className="rounded-xl border border-slate-200 bg-white p-3 shadow-sm space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1" role="tablist" aria-label="Status filter">
          {FILTERS.map((f) => (
            <button
              key={f.key}
              type="button"
              onClick={() => onFilter(f.key)}
              className={`rounded-lg px-3 py-1.5 text-sm font-medium transition ${
                filter === f.key
                  ? 'bg-blue-600 text-white shadow-sm'
                  : 'text-slate-600 hover:bg-slate-100'
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {chips.map((c) => (
            <span
              key={c.label}
              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium ${c.cls}`}
            >
              {c.label}
              <span className="font-mono tabular-nums">{c.value}</span>
            </span>
          ))}
        </div>
      </div>
      <div className="flex items-center gap-3">
        <div className="h-2 flex-1 overflow-hidden rounded-full bg-slate-100">
          <div
            className={`h-full rounded-full transition-all duration-300 ${busy ? 'bg-blue-500' : 'bg-emerald-500'}`}
            style={{ width: `${Math.max(0, Math.min(100, pct))}%` }}
          />
        </div>
        <span className="w-52 truncate text-right font-mono text-[11px] tabular-nums text-slate-500" title={progress.stage}>
          {busy
            ? progress.stage || 'Processing…'
            : progress.total > 0
              ? stats.pending === progress.total
                ? `${progress.total} loaded · ready`
                : `${progress.done}/${progress.total} done`
              : 'Idle'}
        </span>
      </div>
    </div>
  );
}
