import { useMemo } from 'react';
import type { BatchContext, PhotoRecord } from '../types';
import type { ExcelRecord } from '../utils/xlsxParse';

interface Props {
  records: PhotoRecord[];
  excelRows: ExcelRecord[];
  context: BatchContext;
  onChange: (next: BatchContext) => void;
  disabled?: boolean;
}

function uniq(values: (string | undefined)[]): string[] {
  return Array.from(new Set(values.map((v) => (v ?? '').trim()).filter(Boolean))).sort((a, b) =>
    a.localeCompare(b),
  );
}

export default function Filters({ records, excelRows, context, onChange, disabled }: Props) {
  const allBlocks = useMemo(
    () => uniq([...excelRows.map((r) => r.block), ...records.map((r) => r.block)]),
    [excelRows, records],
  );
  const sites = useMemo(() => {
    const rows = excelRows.filter((r) => !context.block || (r.block ?? '') === context.block);
    const recs = records.filter((r) => !context.block || (r.block ?? '') === context.block);
    return uniq([...rows.map((r) => r.site), ...recs.map((r) => r.site)]);
  }, [excelRows, records, context.block]);
  const activities = useMemo(() => {
    const rows = excelRows.filter(
      (r) =>
        (!context.block || (r.block ?? '') === context.block) &&
        (!context.site || (r.site ?? '') === context.site),
    );
    const recs = records.filter(
      (r) =>
        (!context.block || (r.block ?? '') === context.block) &&
        (!context.site || (r.site ?? '') === context.site),
    );
    return uniq([...rows.map((r) => r.activity), ...recs.map((r) => r.activity)]);
  }, [excelRows, records, context.block, context.site]);

  const selectCls =
    'h-9 rounded-lg border border-slate-200 bg-white px-2.5 text-sm text-slate-700 shadow-sm focus:border-blue-400 focus:outline-none focus:ring-2 focus:ring-blue-100 disabled:opacity-50';

  return (
    <div className="flex flex-wrap items-end gap-3">
      <label className="flex flex-col gap-1">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Block</span>
        <select
          className={selectCls}
          disabled={disabled}
          value={context.block ?? ''}
          onChange={(e) => onChange({ block: e.target.value || undefined })}
        >
          <option value="">All blocks</option>
          {allBlocks.map((b) => (
            <option key={b} value={b}>
              {b}
            </option>
          ))}
        </select>
      </label>
      <label className="flex flex-col gap-1">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Site</span>
        <select
          className={selectCls}
          disabled={disabled}
          value={context.site ?? ''}
          onChange={(e) => onChange({ block: context.block, site: e.target.value || undefined })}
        >
          <option value="">All sites</option>
          {sites.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
      </label>
      <label className="flex flex-col gap-1">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
          Activity (optional)
        </span>
        <select
          className={selectCls}
          disabled={disabled}
          value={context.activity ?? ''}
          onChange={(e) =>
            onChange({ block: context.block, site: context.site, activity: e.target.value || undefined })
          }
        >
          <option value="">Any activity</option>
          {activities.map((a) => (
            <option key={a} value={a}>
              {a}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}
