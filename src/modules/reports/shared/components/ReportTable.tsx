import React, { useMemo } from 'react';
import { useFormatters } from '@/core/utils/useFormatters';
import { useTranslation } from '@/core/i18n/useTranslation';
import { cn } from '@/core/utils';
import type { ReportColumnDef, ReportRow } from '../types';

export interface ReportTableProps {
  columns: ReportColumnDef[];
  rows: object[];
  totals?: { label: string; values: Record<string, number | string> };
  /** Totals-row label; defaults to i18n `common.total`. */
  totalsLabel?: string;
  title?: string;
  maxRows?: number;
  actions?: React.ReactNode;
}

type Fmt = { money: (v: number | string, c?: string) => string; num: (v: number | string) => string; date: (d: Date | string) => string };

function buildCell(col: ReportColumnDef, row: ReportRow | undefined, fmt: Fmt): { text: string; numeric: boolean; negative: boolean } {
  const value = row?.[col.key];
  const numeric = col.format === 'money' || col.format === 'number' || col.format === 'quantity' || col.format === 'percent';
  if (value === null || value === undefined || value === '') return { text: '-', numeric, negative: false };
  const num = Number(value);
  const negative = numeric && Number.isFinite(num) && num < 0;
  switch (col.format) {
    case 'money':
      return { text: fmt.money(value as number | string, col.currency), numeric, negative };
    case 'number':
    case 'quantity':
      return { text: fmt.num(value as number | string), numeric, negative };
    case 'date': {
      const d = new Date(String(value));
      if (isNaN(d.getTime())) return { text: String(value), numeric: false, negative: false };
      return { text: fmt.date(d), numeric: false, negative: false };
    }
    case 'percent':
      return { text: `${num.toFixed(1)}%`, numeric, negative };
    default:
      return { text: String(value), numeric: false, negative: false };
  }
}

export function ReportTable({ columns, rows, totals, totalsLabel, maxRows, actions }: ReportTableProps) {
  const { formatCurrency, formatNumber, formatDate } = useFormatters();
  const { t } = useTranslation();
  const displayRows = useMemo(() => (maxRows ? rows.slice(0, maxRows) : rows), [rows, maxRows]);
  const fmt: Fmt = { money: formatCurrency, num: formatNumber, date: formatDate };
  const effectiveTotalsLabel = totalsLabel ?? totals?.label ?? t('common.total', { default: 'الإجمالي' });

  return (
    <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden shadow-sm">
      {/* horizontal scroll on small screens; never force RTL alignment */}
      <div className="overflow-x-auto">
        <table className="w-full text-sm border-collapse min-w-[640px]">
          <thead className="bg-slate-100 dark:bg-slate-800 border-b border-slate-200 dark:border-slate-700">
            <tr>
              {columns.map((col) => (
                <th
                  key={col.key}
                  className={cn(
                    'px-4 py-2.5 font-semibold text-slate-600 dark:text-slate-300 whitespace-nowrap',
                    col.format === 'money' || col.format === 'number' || col.format === 'quantity' || col.format === 'percent' ? 'text-end' : 'text-start',
                  )}
                >
                  {col.header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {displayRows.map((row, i) => (
              <tr key={i} className="hover:bg-slate-50 dark:hover:bg-slate-900/50 transition-colors border-t border-slate-100 dark:border-slate-800">
                {columns.map((col) => {
                  const cell = buildCell(col, row as unknown as ReportRow, fmt);
                  return (
                    <td
                      key={col.key}
                      className={cn(
                        'px-4 py-2.5',
                        cell.numeric && 'text-end tabular-nums',
                        cell.numeric && col.format === 'money' && (cell.negative ? 'text-rose-600 dark:text-rose-300' : 'text-emerald-600 dark:text-emerald-300 font-medium'),
                      )}
                    >
                      {cell.text}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
          {totals && (
            <tfoot>
              <tr className="bg-slate-100 dark:bg-slate-800 font-bold">
                {columns.map((col, idx) => (
                  <td key={col.key} className="px-4 py-2.5">
                    {idx === 0
                      ? effectiveTotalsLabel
                      : (col.key in totals.values
                        ? buildCell(col, totals.values as unknown as ReportRow, fmt).text
                        : '')}
                  </td>
                ))}
              </tr>
            </tfoot>
          )}
        </table>
      </div>
      {actions && <div className="px-4 py-2 flex justify-end gap-2 border-t border-slate-100 dark:border-slate-800">{actions}</div>}
    </div>
  );
}
