import { useRef, useState } from 'react';

interface Props {
  zipName: string | null;
  excelName: string | null;
  zipSummary: string | null;
  excelSummary: string | null;
  busy: boolean;
  loadingZip: boolean;
  excelSheets: string[];
  sheetName: string | null;
  onZipFile: (file: File) => void;
  onExcelFile: (file: File) => void;
  onSheetChange: (sheetName: string) => void;
  onDownloadTemplate: () => void;
  onLoadDemo: () => void;
}

export default function UploadStrip({
  zipName,
  excelName,
  zipSummary,
  excelSummary,
  busy,
  loadingZip,
  excelSheets,
  sheetName,
  onZipFile,
  onExcelFile,
  onSheetChange,
  onDownloadTemplate,
  onLoadDemo,
}: Props) {
  const zipInput = useRef<HTMLInputElement | null>(null);
  const excelInput = useRef<HTMLInputElement | null>(null);
  const [dragZip, setDragZip] = useState(false);
  const [dragExcel, setDragExcel] = useState(false);

  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
      <div className="grid gap-3 md:grid-cols-2">
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragZip(true);
          }}
          onDragLeave={() => setDragZip(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragZip(false);
            const f = e.dataTransfer.files?.[0];
            if (f) onZipFile(f);
          }}
          className={`flex items-center justify-between gap-3 rounded-lg border-2 border-dashed px-4 py-3 transition ${
            dragZip ? 'border-blue-400 bg-blue-50' : zipName ? 'border-emerald-200 bg-emerald-50/60' : 'border-slate-200 bg-slate-50/60'
          }`}
        >
          <div className="min-w-0">
            <div className="text-sm font-semibold text-slate-800">Original Photos ZIP</div>
            <div className="truncate text-xs text-slate-500">
              {zipName ? <span className="font-mono">{zipName}</span> : 'Drop a .zip of survey photos, or choose a file'}
            </div>
            {zipSummary && <div className="text-[11px] font-medium text-emerald-700">{zipSummary}</div>}
          </div>
          <input
            ref={zipInput}
            type="file"
            accept=".zip,application/zip"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) onZipFile(f);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            onClick={() => zipInput.current?.click()}
            className="shrink-0 rounded-lg bg-blue-600 px-3 py-1.5 text-sm font-semibold text-white shadow-sm hover:bg-blue-700"
          >
            {loadingZip ? 'Loading…' : zipName ? 'Change ZIP' : 'Choose ZIP'}
          </button>
        </div>

        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragExcel(true);
          }}
          onDragLeave={() => setDragExcel(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragExcel(false);
            const f = e.dataTransfer.files?.[0];
            if (f) onExcelFile(f);
          }}
          className={`flex items-center justify-between gap-3 rounded-lg border-2 border-dashed px-4 py-3 transition ${
            dragExcel ? 'border-blue-400 bg-blue-50' : excelName ? 'border-emerald-200 bg-emerald-50/60' : 'border-slate-200 bg-slate-50/60'
          }`}
        >
          <div className="min-w-0">
            <div className="text-sm font-semibold text-slate-800">Correction Excel Sheet</div>
            <div className="truncate text-xs text-slate-500">
              {excelName ? <span className="font-mono">{excelName}</span> : '.xlsx, .xls, or .csv'}
            </div>
            {excelSummary && <div className="text-[11px] font-medium text-emerald-700">{excelSummary}</div>}
            {excelSheets.length > 1 && (
              <label className="mt-1 flex items-center gap-1.5 text-[11px] text-slate-500">
                Sheet
                <select
                  value={sheetName ?? ''}
                  onChange={(e) => onSheetChange(e.target.value)}
                  className="h-7 rounded-md border border-slate-200 bg-white px-1.5 text-xs text-slate-700 focus:border-blue-400 focus:outline-none"
                >
                  {excelSheets.map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
          <input
            ref={excelInput}
            type="file"
            accept=".xlsx,.xls,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) onExcelFile(f);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            onClick={() => excelInput.current?.click()}
            className="shrink-0 rounded-lg bg-blue-600 px-3 py-1.5 text-sm font-semibold text-white shadow-sm hover:bg-blue-700"
          >
            {excelName ? 'Change Sheet' : 'Choose Sheet'}
          </button>
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={onDownloadTemplate}
          className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50"
        >
          Download Sample Template
        </button>
        <button
          type="button"
          disabled={busy || loadingZip}
          onClick={onLoadDemo}
          className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-1.5 text-sm font-semibold text-blue-700 hover:bg-blue-100 disabled:opacity-50"
        >
          Load Demo Batch (6 Photos)
        </button>
        <span className="ml-auto text-[11px] text-slate-400">
          Matching: filename → stem → output name → record_id → fuzzy → Block+Site+Activity
        </span>
      </div>
    </div>
  );
}
