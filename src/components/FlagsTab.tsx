import { useMemo, useState } from 'react';
import type { FlagCode, PhotoRecord } from '../types';

interface Props {
  records: PhotoRecord[];
}

const FILTER_CODES: FlagCode[] = ['DOUBLE_WATERMARK', 'PHONE_STORAGE', 'GPS_MISMATCH', 'OCR_FALLBACK'];

const CODE_STYLE: Record<string, string> = {
  DOUBLE_WATERMARK: 'bg-violet-50 text-violet-700 border-violet-200',
  PHONE_STORAGE: 'bg-amber-50 text-amber-700 border-amber-200',
  GPS_MISMATCH: 'bg-sky-50 text-sky-700 border-sky-200',
  OCR_FALLBACK: 'bg-rose-50 text-rose-700 border-rose-200',
  UNMATCHED: 'bg-orange-50 text-orange-700 border-orange-200',
  AI_OCR: 'bg-fuchsia-50 text-fuchsia-700 border-fuchsia-200',
  FAILED: 'bg-red-50 text-red-700 border-red-200',
};

export default function FlagsTab({ records }: Props) {
  const [filter, setFilter] = useState<FlagCode | 'ALL'>('ALL');

  const flagged = useMemo(() => records.filter((r) => r.flags.length > 0), [records]);
  const visible = useMemo(
    () =>
      filter === 'ALL'
        ? flagged
        : flagged.filter((r) => r.flags.some((f) => f.code === filter)),
    [flagged, filter],
  );

  const counts = useMemo(() => {
    const c: Record<string, number> = { ALL: flagged.length };
    for (const code of FILTER_CODES) c[code] = flagged.filter((r) => r.flags.some((f) => f.code === code)).length;
    return c;
  }, [flagged]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => setFilter('ALL')}
          className={`rounded-lg px-3 py-1.5 text-sm font-medium ${
            filter === 'ALL' ? 'bg-blue-600 text-white' : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-50'
          }`}
        >
          All flags <span className="ml-1 font-mono tabular-nums">{counts.ALL}</span>
        </button>
        {FILTER_CODES.map((code) => (
          <button
            key={code}
            type="button"
            onClick={() => setFilter(code)}
            className={`rounded-lg px-3 py-1.5 text-xs font-semibold tracking-wide ${
              filter === code
                ? 'bg-blue-600 text-white'
                : 'border border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
            }`}
          >
            <span className="font-mono">{code}</span>
            <span className="ml-1.5 font-mono tabular-nums opacity-70">{counts[code] ?? 0}</span>
          </button>
        ))}
      </div>

      {visible.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-300 bg-white/70 px-6 py-12 text-center text-sm text-slate-500">
          No flags for this filter.
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
          <table className="min-w-full divide-y divide-slate-200 text-sm">
            <thead className="bg-slate-50 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-2.5">Photo</th>
                <th className="px-4 py-2.5">Location</th>
                <th className="px-4 py-2.5">Flags</th>
                <th className="px-4 py-2.5">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {visible.map((r) => (
                <tr key={r.id} className="align-top hover:bg-slate-50/60">
                  <td className="px-4 py-3">
                    <div className="flex items-start gap-3">
                      <img
                        src={r.beforeUrl}
                        alt=""
                        className="h-12 w-16 shrink-0 rounded border border-slate-200 object-cover"
                      />
                      <div className="min-w-0">
                        <div className="truncate font-medium text-slate-800">{r.filename}</div>
                        <div className="truncate font-mono text-[11px] text-slate-400">{r.originalPath}</div>
                      </div>
                    </div>
                  </td>
                  <td className="px-4 py-3 text-xs text-slate-600">
                    <div>{[r.block, r.site, r.activity].filter(Boolean).join(' / ') || '—'}</div>
                    {r.recordId && <div className="font-mono text-[11px] text-slate-400">{r.recordId}</div>}
                  </td>
                  <td className="px-4 py-3">
                    <div className="space-y-1.5">
                      {r.flags.map((f, i) => (
                        <div key={i} className="flex flex-wrap items-start gap-2">
                          <span
                            className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                              CODE_STYLE[f.code] ?? 'bg-slate-50 text-slate-600 border-slate-200'
                            }`}
                          >
                            {f.code}
                          </span>
                          <span className="text-xs text-slate-600">{f.message}</span>
                        </div>
                      ))}
                    </div>
                  </td>
                  <td className="px-4 py-3 text-xs">
                    <span className="rounded bg-slate-100 px-2 py-0.5 font-medium text-slate-600">{r.status}</span>
                    {r.byteIdentical && (
                      <div className="mt-1 text-[11px] font-medium text-emerald-700">byte-identical</div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
