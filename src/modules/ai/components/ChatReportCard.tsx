import { lazy, memo, Suspense, useCallback, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, FileDown, FileSpreadsheet, Loader2, Printer } from 'lucide-react';
import { useTranslation } from '@/core/i18n/useTranslation';
import { cn } from '@/core/utils';
import type { ChatReportData } from '../types';
import {
  buildSpecFromChatReport,
  findChartSvg,
  svgElementToPngDataUrl,
} from '../engine/reportExport';

/**
 * ChatReportCard — the visible face of a structured tool report inside the
 * chat: KPI summary, chart (lazy Recharts), full table, and per-REPLY
 * print / PDF / Excel actions backed by the universal core/reports engine
 * (the same branded spec every report page uses). Exporting captures the
 * rendered chart SVG as a PNG so the printed/PDF report includes it.
 *
 * Scope is exactly this card's payload — never the whole session.
 */

const ChatChart = lazy(() =>
  import('./ChatChart').then((m) => ({ default: m.ChatChart })),
);

const VISIBLE_ROWS = 12;

function formatCell(v: unknown, format?: string): string {
  if (v === null || v === undefined) return '';
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^-?\d/.test(v) ? Number(v) : NaN;
  if (format === 'money' && Number.isFinite(n)) return n.toLocaleString('ar-YE');
  if ((format === 'number' || format === 'quantity') && Number.isFinite(n)) {
    return n.toLocaleString('ar-YE', { maximumFractionDigits: 2 });
  }
  if (format === 'percent' && Number.isFinite(n)) return `${n.toLocaleString('ar-YE', { maximumFractionDigits: 1 })}%`;
  return String(v);
}

interface ChatReportCardProps {
  data: ChatReportData;
}

export const ChatReportCard = memo(function ChatReportCard({ data }: ChatReportCardProps) {
  const { t } = useTranslation();
  const [showAll, setShowAll] = useState(false);
  const [busy, setBusy] = useState<'print' | 'pdf' | 'excel' | null>(null);
  const chartRef = useRef<HTMLDivElement | null>(null);

  const visibleRows = showAll ? data.rows : data.rows.slice(0, VISIBLE_ROWS);
  const canExpand = data.rows.length > VISIBLE_ROWS;

  const runExport = useCallback(
    async (kind: 'print' | 'pdf' | 'excel') => {
      setBusy(kind);
      try {
        const exporters = await import('@/core/reports');
        const { getReportBranding } = exporters;
        const chartPng = data.chart
          ? await svgElementToPngDataUrl(findChartSvg(chartRef.current))
          : null;
        const spec = buildSpecFromChatReport(data, {
          branding: getReportBranding(),
          title: data.title,
          chartPngDataUrl: chartPng,
        });
        if (kind === 'print') exporters.printReportHtml(spec);
        else if (kind === 'pdf') await exporters.exportReportPdf(spec);
        else await exporters.exportReportExcel(spec);
      } catch {
        /* best-effort: exporters surface their own errors in report pages;
           chat must never crash on a failed print dialog cancel etc. */
      } finally {
        setBusy(null);
      }
    },
    [data],
  );

  const actionBtn =
    'inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-lg border transition-colors ' +
    'border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800/80 text-zinc-600 dark:text-zinc-300 ' +
    'hover:bg-primary-50 dark:hover:bg-primary-950/40 hover:border-primary-300 dark:hover:border-primary-700 hover:text-primary-700 dark:hover:text-primary-300 disabled:opacity-50';

  return (
    <div
      className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800/60 shadow-card overflow-hidden"
      dir="rtl"
    >
      {/* Header + per-reply export actions */}
      <div className="flex items-center gap-2 px-3 py-2 border-b border-zinc-100 dark:border-zinc-700/60">
        <span className="text-xs font-bold text-zinc-800 dark:text-zinc-100 truncate">{data.title}</span>
        <span className="text-[10px] text-zinc-400 flex-shrink-0">
          {t('ai.report.rowsCount', { count: data.totalAvailable ?? data.rows.length })}
        </span>
        <div className="ms-auto flex items-center gap-1.5 flex-shrink-0">
          <button
            type="button"
            className={actionBtn}
            disabled={busy !== null}
            onClick={() => void runExport('print')}
            title={t('ai.report.print')}
            aria-label={t('ai.report.print')}
          >
            {busy === 'print' ? <Loader2 size={13} className="animate-spin" /> : <Printer size={13} />}
            <span className="hidden sm:inline">{t('ai.report.print')}</span>
          </button>
          <button
            type="button"
            className={actionBtn}
            disabled={busy !== null}
            onClick={() => void runExport('pdf')}
            title={t('ai.report.exportPdf')}
            aria-label={t('ai.report.exportPdf')}
          >
            {busy === 'pdf' ? <Loader2 size={13} className="animate-spin" /> : <FileDown size={13} />}
            PDF
          </button>
          <button
            type="button"
            className={actionBtn}
            disabled={busy !== null}
            onClick={() => void runExport('excel')}
            title={t('ai.report.exportExcel')}
            aria-label={t('ai.report.exportExcel')}
          >
            {busy === 'excel' ? <Loader2 size={13} className="animate-spin" /> : <FileSpreadsheet size={13} />}
            <span className="hidden sm:inline">Excel</span>
          </button>
        </div>
      </div>

      {/* KPI summary lines (scalar stats from the same payload) */}
      {data.summary && data.summary.length > 0 && (
        <div className="px-3 py-2 flex flex-wrap gap-x-4 gap-y-1 border-b border-zinc-100 dark:border-zinc-700/60">
          {data.summary.map((line, i) => (
            <span key={i} className="text-[11px] text-zinc-600 dark:text-zinc-300">
              {line}
            </span>
          ))}
        </div>
      )}

      {/* Chart */}
      {data.chart && (
        <div className="px-3 py-2" ref={chartRef}>
          <div className="text-[11px] font-semibold text-zinc-500 dark:text-zinc-400 mb-1">
            {data.chart.title}
          </div>
          <Suspense
            fallback={
              <div className="flex items-center justify-center h-[260px] text-zinc-400">
                <Loader2 size={18} className="animate-spin" />
              </div>
            }
          >
            <ChatChart data={data} />
          </Suspense>
        </div>
      )}

      {/* Table */}
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-[11px]">
          <thead>
            <tr>
              {data.columns.map((col) => (
                <th
                  key={col.key}
                  className="border-t border-zinc-100 dark:border-zinc-700/60 bg-zinc-50 dark:bg-zinc-800 px-2 py-1.5 text-start font-semibold text-zinc-700 dark:text-zinc-200 whitespace-nowrap"
                >
                  {col.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visibleRows.map((row, ri) => (
              <tr key={ri} className={ri % 2 === 1 ? 'bg-zinc-50/70 dark:bg-zinc-800/40' : undefined}>
                {data.columns.map((col) => (
                  <td
                    key={col.key}
                    className={cn(
                      'px-2 py-1.5 text-zinc-700 dark:text-zinc-300 border-t border-zinc-100 dark:border-zinc-700/50 whitespace-nowrap',
                      (col.format === 'money' || col.format === 'number' || col.format === 'quantity' || col.format === 'percent') && 'text-end tabular-nums',
                    )}
                  >
                    {formatCell(row[col.key], col.format)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
          {data.totals && (
            <tfoot>
              <tr className="bg-primary-50/70 dark:bg-primary-950/30 font-bold">
                {data.columns.map((col, idx) => (
                  <td
                    key={col.key}
                    className="px-2 py-1.5 text-zinc-800 dark:text-zinc-100 border-t-2 border-primary-200 dark:border-primary-800 text-start"
                  >
                    {idx === 0
                      ? data.totals!.label
                      : col.key in data.totals!.values
                        ? formatCell(data.totals!.values[col.key], col.format)
                        : ''}
                  </td>
                ))}
              </tr>
            </tfoot>
          )}
        </table>
      </div>

      {canExpand && (
        <button
          type="button"
          onClick={() => setShowAll((v) => !v)}
          className="flex items-center gap-1 px-3 py-1.5 text-[11px] text-primary-600 dark:text-primary-400 hover:bg-primary-50 dark:hover:bg-primary-950/40 w-full justify-center"
          aria-expanded={showAll}
        >
          {showAll ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          {showAll
            ? t('ai.report.showLess')
            : t('ai.report.showAll', { count: data.rows.length })}
        </button>
      )}
      {data.truncated && (
        <div className="px-3 py-1.5 text-[10px] text-amber-600 dark:text-amber-400 border-t border-zinc-100 dark:border-zinc-700/60">
          {t('ai.report.truncatedNote', { shown: data.rows.length, total: data.totalAvailable ?? data.rows.length })}
        </div>
      )}
    </div>
  );
});
