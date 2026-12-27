import { useEffect, useRef, useState } from 'react';
import type { LogLine } from '../types';

interface Props {
  logs: LogLine[];
}

const LEVEL_COLOR: Record<LogLine['level'], string> = {
  info: 'text-slate-300',
  ok: 'text-emerald-300',
  warn: 'text-amber-300',
  error: 'text-rose-400',
};

export default function LogTerminal({ logs }: Props) {
  const [open, setOpen] = useState(false);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (open && bodyRef.current) bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
  }, [logs, open]);

  const last = logs[logs.length - 1];

  return (
    <div className="rounded-xl border border-slate-200 bg-white shadow-sm overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between px-4 py-2.5 text-left"
        aria-expanded={open}
      >
        <span className="flex items-center gap-2 text-sm font-semibold text-slate-700">
          <span className="inline-block h-2 w-2 rounded-full bg-blue-500" />
          Processing log
          <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-slate-500">
            {logs.length}
          </span>
        </span>
        <span className="flex items-center gap-3">
          {!open && last && (
            <span className="hidden max-w-[46vw] truncate font-mono text-[11px] text-slate-400 sm:inline">
              {last.text}
            </span>
          )}
          <span className="text-xs font-medium text-slate-500">{open ? 'Collapse' : 'Expand'}</span>
        </span>
      </button>
      {open && (
        <div
          ref={bodyRef}
          id="processing-log"
          className="max-h-64 overflow-y-auto px-4 py-3 font-mono text-[11.5px] leading-5"
          style={{ backgroundColor: '#0B1220' }}
        >
          {logs.length === 0 ? (
            <div className="text-slate-500">No activity yet.</div>
          ) : (
            logs.map((l, i) => (
              <div key={i} className="flex gap-2 whitespace-pre-wrap break-words">
                <span className="shrink-0 text-slate-500 tabular-nums">{l.time}</span>
                <span className={`shrink-0 uppercase ${LEVEL_COLOR[l.level]}`}>{l.level}</span>
                <span className={LEVEL_COLOR[l.level]}>{l.text}</span>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
