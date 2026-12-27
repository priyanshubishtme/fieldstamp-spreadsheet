import { useMemo } from 'react';
import type { PhotoRecord } from '../types';
import type { ParsedWorkbook } from '../utils/xlsxParse';
import { FIELDS, FIELD_LABELS } from '../types';

interface Props {
  records: PhotoRecord[];
  excel: ParsedWorkbook | null;
}

export default function ExcelTab({ records, excel }: Props) {
  const matched = useMemo(() => records.filter((r) => r.matched), [records]);
  const unmatchedPhotos = useMemo(() => records.filter((r) => !r.matched), [records]);
  const unmatchedRows = useMemo(() => {
    if (!excel) return [];
    const used = new Set<number>();
    for (const r of records) {
      if (r.matched && r.excelRowIndex != null) used.add(r.excelRowIndex);
    }
    return excel.rows.filter((row) => !used.has(row.rowIndex));
  }, [excel, records]);

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      {/* Matched */}
      <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
        <header className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-4 py-2.5">
          <h2 className="text-sm font-semibold text-slate-700">Matched rows</h2>
          <span className="rounded-full bg-emerald-50 px-2 py-0.5 font-mono text-xs font-semibold tabular-nums text-emerald-700">
            {matched.length}
          </span>
        </header>
        {matched.length === 0 ? (
          <div className="px-4 py-10 text-center text-xs text-slate-500">No photos matched yet.</div>
        ) : (
          <div className="max-h-[65vh] overflow-y-auto">
            <table className="min-w-full divide-y divide-slate-100 text-xs">
              <thead className="sticky top-0 bg-white text-left text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-4 py-2">Photo</th>
                  <th className="px-4 py-2">Excel row</th>
                  <th className="px-4 py-2">Match</th>
                  <th className="px-4 py-2">Fields in sheet</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {matched.map((r) => (
                  <tr key={r.id} className="align-top">
                    <td className="px-4 py-2.5">
                      <div className="font-medium text-slate-800">{r.filename}</div>
                      <div className="font-mono text-[10px] text-slate-400">{r.originalPath}</div>
                    </td>
                    <td className="px-4 py-2.5">
                      <div className="font-mono text-slate-700">
                        {r.recordId ?? `Row ${(r.excelRowIndex ?? 0) + 1}`}
                      </div>
                      <div className="text-[10px] text-slate-500">
                        {[r.block, r.site, r.activity].filter(Boolean).join(' / ') || '—'}
                      </div>
                    </td>
                    <td className="px-4 py-2.5">
                      <span className="rounded bg-blue-50 px-1.5 py-0.5 font-mono text-[10px] text-blue-700">
                        {r.matchType}
                      </span>
                      {r.matchScore != null && r.matchScore < 1 && (
                        <span className="ml-1 font-mono text-[10px] tabular-nums text-slate-400">
                          {(r.matchScore * 100).toFixed(0)}%
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-2.5">
                      <div className="flex flex-wrap gap-1">
                        {FIELDS.filter((f) => r.excel[f] != null).map((f) => (
                          <span
                            key={f}
                            className={`rounded border px-1.5 py-0.5 font-mono text-[10px] tabular-nums ${
                              r.actions[f] === 'update'
                                ? 'border-blue-200 bg-blue-50 text-blue-700'
                                : 'border-slate-200 bg-slate-50 text-slate-600'
                            }`}
                            title={`${FIELD_LABELS[f]}: ${r.excel[f]} → ${r.actions[f]}`}
                          >
                            {f}
                          </span>
                        ))}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Unmatched */}
      <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
        <header className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-4 py-2.5">
          <h2 className="text-sm font-semibold text-slate-700">Unmatched</h2>
          <span className="rounded-full bg-amber-50 px-2 py-0.5 font-mono text-xs font-semibold tabular-nums text-amber-700">
            {unmatchedRows.length + unmatchedPhotos.length}
          </span>
        </header>
        <div className="max-h-[65vh] space-y-4 overflow-y-auto p-4">
          {!excel && (
            <div className="rounded-lg border border-dashed border-slate-200 px-3 py-6 text-center text-xs text-slate-500">
              No correction sheet loaded.
            </div>
          )}
          {excel && excel.warnings.length > 0 && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-800">
              {excel.warnings.map((w, i) => (
                <div key={i}>{w}</div>
              ))}
            </div>
          )}
          <div>
            <h3 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              Excel rows with no photo ({unmatchedRows.length})
            </h3>
            {unmatchedRows.length === 0 ? (
              <div className="text-xs text-slate-400">None — every sheet row found a photo.</div>
            ) : (
              <ul className="space-y-1.5">
                {unmatchedRows.map((row) => (
                  <li key={row.rowIndex} className="rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono font-semibold text-slate-700">
                        {row.recordId ?? `Row ${row.rowIndex + 1}`}
                      </span>
                      <span className="font-mono text-[10px] text-slate-500">
                        {row.sourceFilename ?? 'no filename'}
                      </span>
                    </div>
                    <div className="mt-0.5 text-[11px] text-slate-500">
                      {[row.block, row.site, row.activity].filter(Boolean).join(' / ') || '—'}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div>
            <h3 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              Photos with no row ({unmatchedPhotos.length})
            </h3>
            {unmatchedPhotos.length === 0 ? (
              <div className="text-xs text-slate-400">None — every photo matched a sheet row.</div>
            ) : (
              <ul className="space-y-1.5">
                {unmatchedPhotos.map((r) => (
                  <li key={r.id} className="flex items-center gap-3 rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs">
                    <img src={r.beforeUrl} alt="" className="h-9 w-12 rounded border border-slate-200 object-cover" />
                    <div className="min-w-0">
                      <div className="truncate font-medium text-slate-700">{r.filename}</div>
                      <div className="truncate font-mono text-[10px] text-slate-400">{r.originalPath}</div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
