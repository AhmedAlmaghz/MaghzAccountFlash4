import React, { memo } from 'react';
import { useTranslation } from '@/core/i18n/useTranslation';
import { cn } from '@/core/utils';

/**
 * Mobile display role for a column in card mode (below md breakpoint).
 *  - 'title'    : primary row title of the card (usually first visible)
 *  - 'subtitle' : secondary line under the title
 *  - 'meta'     : key/value chip rendered in the card meta grid
 *  - 'status'   : badge pinned to the card top corner
 *  - 'actions'  : action buttons pinned to the card footer
 *  - 'hidden'   : not rendered on mobile
 * Columns without a mobile role default to 'meta'.
 */
export type ColumnMobileRole = 'title' | 'subtitle' | 'status' | 'meta' | 'actions' | 'hidden';

/**
 * Totals row rendered under a table, aligned with the visible columns.
 * Values are keyed by column key; the label shows in the first column when
 * that column has no explicit cell.
 */
export interface TableFooterSpec {
  label?: React.ReactNode;
  cells: Record<string, React.ReactNode>;
}

export interface TableProps<T> {
  data: T[];
  columns: {
    key: string;
    header: string;
    width?: string;
    align?: 'left' | 'center' | 'right';
    render?: (row: T, index: number) => React.ReactNode;
    mobile?: ColumnMobileRole;
  }[];
  keyExtractor: (row: T, index: number) => string;
  isLoading?: boolean;
  emptyMessage?: string;
  className?: string;
  onRowClick?: (row: T) => void;
  /**
   * Per-row extra classes (e.g. soft-deleted rows rendered in red with
   * strikethrough). Applied to desktop cells (tail-merge wins over the base
   * cell color) and to the mobile card root.
   */
  rowClassName?: (row: T) => string | undefined;
  /**
   * Totals row for the rows currently displayed — receives the rows the table
   * actually renders (after its own column filters and sorting), not the full
   * dataset. Rendered as a <tfoot> on desktop and a summary card on mobile.
   */
  footer?: (rows: T[]) => TableFooterSpec | null;
}

function cellValue<T>(row: T, col: TableProps<T>['columns'][number]): React.ReactNode {
  if (col.render) return col.render(row, 0);
  const val = (row as Record<string, unknown>)[col.key];
  if (val === null || val === undefined) return '-';
  if (val instanceof Date) return val.toLocaleDateString();
  return String(val);
}

/* ---------------- Skeleton loading ---------------- */
function TableSkeleton() {
  return (
    <div className="border border-zinc-200 dark:border-zinc-800 rounded-xl bg-white dark:bg-zinc-900 p-4 space-y-3">
      {[0, 1, 2, 3].map((i) => (
        <div key={i} className="flex items-center gap-4">
          <div className="skeleton h-5 w-2/5" />
          <div className="skeleton h-5 w-1/5" />
          <div className="skeleton h-5 w-1/4 ms-auto" />
        </div>
      ))}
    </div>
  );
}

/* ---------------- Mobile card list ---------------- */
function MobileCards<T>({
  data,
  columns,
  keyExtractor,
  onRowClick,
  emptyMessage,
  rowClassName,
}: Pick<TableProps<T>, 'data' | 'columns' | 'keyExtractor' | 'onRowClick' | 'rowClassName'> & { emptyMessage: string }) {
  const titleCol = columns.find((c) => c.mobile === 'title') ?? columns[0];
  const subtitleCol = columns.find((c) => c.mobile === 'subtitle');
  const statusCol = columns.find((c) => c.mobile === 'status');
  const actionsCol = columns.find((c) => c.mobile === 'actions');
  const metaCols = columns.filter(
    (c) => c.mobile !== 'hidden' && c !== titleCol && c !== subtitleCol && c !== statusCol && c !== actionsCol
  );

  if (data.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-12 text-zinc-400 text-sm">
        {emptyMessage}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      {data.map((row, rowIndex) => (
        <div
          key={keyExtractor(row, rowIndex)}
          onClick={() => onRowClick?.(row)}
          className={cn(
            'bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-4 shadow-card',
            'transition-all duration-150 active:scale-[0.99]',
            onRowClick && 'cursor-pointer hover:shadow-lift hover:border-primary-200 dark:hover:border-primary-800',
            rowClassName?.(row)
          )}
        >
          {/* Card head: title + status badge */}
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-50 font-semibold truncate">
                {titleCol ? cellValue(row, titleCol) : '-'}
              </div>
              {subtitleCol && (
                <div className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5 truncate">
                  {cellValue(row, subtitleCol)}
                </div>
              )}
            </div>
            {statusCol && <div className="shrink-0">{cellValue(row, statusCol)}</div>}
          </div>

          {/* Meta grid */}
          {metaCols.length > 0 && (
            <div className="grid grid-cols-2 gap-x-3 gap-y-2 mt-3">
              {metaCols.map((col) => (
                <div key={col.key} className="min-w-0">
                  <div className="text-[10px] uppercase font-semibold text-zinc-400 dark:text-zinc-500 mb-0.5">
                    {col.header}
                  </div>
                  <div className="text-xs text-zinc-800 dark:text-zinc-200 truncate tabular">
                    {cellValue(row, col)}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Pinned actions row */}
          {actionsCol && (
            <div
              className="mt-3 pt-3 border-t border-zinc-100 dark:border-zinc-800"
              onClick={(e) => e.stopPropagation()}
            >
              {cellValue(row, actionsCol)}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

/** Mobile rendering of a totals row (below the stacked cards). */
export function TableFooterSummary({
  spec,
  columns,
}: {
  spec: TableFooterSpec;
  columns: { key: string; header: string }[];
}) {
  const entries = columns
    .map((col) => ({ col, cell: spec.cells[col.key] }))
    .filter((e) => e.cell !== undefined && e.cell !== null && e.cell !== '');
  if (entries.length === 0 && !spec.label) return null;
  return (
    <div className="mt-3 rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900 p-4 shadow-card">
      {spec.label && (
        <div className="text-xs font-semibold uppercase text-zinc-500 dark:text-zinc-400 mb-2">{spec.label}</div>
      )}
      {entries.length > 0 && (
        <dl className="grid grid-cols-2 gap-x-3 gap-y-2">
          {entries.map(({ col, cell }) => (
            <div key={col.key} className="min-w-0">
              <dt className="text-[10px] uppercase font-semibold text-zinc-400 dark:text-zinc-500 mb-0.5">{col.header}</dt>
              <dd className="text-xs font-semibold text-zinc-900 dark:text-zinc-100 tabular-nums truncate">{cell}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

function TableNoMemo<T>({
  data,
  columns,
  keyExtractor,
  isLoading,
  emptyMessage,
  className,
  onRowClick,
  rowClassName,
  footer,
}: TableProps<T>) {
  const { t } = useTranslation();
  const resolvedEmptyMessage = emptyMessage ?? t('common.noData');
  if (isLoading) return <TableSkeleton />;

  if (data.length === 0) {
    return (
      <div className="flex items-center justify-center py-12 text-zinc-400">
        {resolvedEmptyMessage}
      </div>
    );
  }

  const footerSpec = footer ? footer(data) : null;

  const alignClass = {
    left: 'text-start',
    center: 'text-center',
    right: 'text-end',
  };

  return (
    <>
      {/* Mobile: stacked cards */}
      <div className={cn('md:hidden', className)}>
        <MobileCards
          data={data}
          columns={columns}
          keyExtractor={keyExtractor}
          onRowClick={onRowClick}
          emptyMessage={resolvedEmptyMessage}
          rowClassName={rowClassName}
        />
        {footerSpec && <TableFooterSummary spec={footerSpec} columns={columns} />}
      </div>

      {/* Desktop: classic table */}
      <div
        className={cn(
          'hidden md:block overflow-x-auto border border-zinc-200 dark:border-zinc-800 rounded-xl bg-white dark:bg-zinc-900',
          className
        )}
      >
        <table className="w-full border-collapse text-start">
          <thead>
            <tr className="bg-zinc-50 dark:bg-zinc-800/70 border-b border-zinc-200 dark:border-zinc-800">
              {columns.map((col) => (
                <th
                  key={col.key}
                  style={{ width: col.width }}
                  className={cn(
                    'px-4 py-3 text-xs font-semibold text-zinc-500 dark:text-zinc-400 uppercase whitespace-nowrap',
                    alignClass[col.align || 'left']
                  )}
                >
                  {col.header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.map((row, rowIndex) => (
              <tr
                key={keyExtractor(row, rowIndex)}
                onClick={() => onRowClick?.(row)}
                className={cn(
                  'border-b border-zinc-200 dark:border-zinc-800 transition-colors',
                  onRowClick && 'cursor-pointer',
                  'hover:bg-primary-50/50 dark:hover:bg-primary-950/30'
                )}
              >
                {columns.map((col) => (
                  <td
                    key={col.key}
                    className={cn(
                      'px-4 py-3.5 text-sm text-zinc-700 dark:text-zinc-200 whitespace-nowrap',
                      alignClass[col.align || 'left'],
                      rowClassName?.(row)
                    )}
                  >
                    {col.render ? col.render(row, rowIndex) : (() => {
                      const val = (row as Record<string, unknown>)[col.key];
                      if (val === null || val === undefined) return '-';
                      if (val instanceof Date) return val.toLocaleDateString();
                      return String(val);
                    })()}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
          {footerSpec && (
            <tfoot>
              <tr className="border-t-2 border-zinc-200 dark:border-zinc-700 bg-zinc-50/80 dark:bg-zinc-800/60 font-semibold">
                {columns.map((col, colIndex) => {
                  const cell = footerSpec.cells[col.key];
                  const content = cell !== undefined && cell !== null
                    ? cell
                    : (colIndex === 0 ? (footerSpec.label ?? null) : null);
                  return (
                    <td
                      key={col.key}
                      className={cn(
                        'px-4 py-3 text-sm text-zinc-900 dark:text-zinc-100 whitespace-nowrap tabular-nums',
                        alignClass[col.align || 'left']
                      )}
                    >
                      {content}
                    </td>
                  );
                })}
              </tr>
            </tfoot>
          )}
        </table>
      </div>
    </>
  );
}

export const Table = memo(TableNoMemo) as typeof TableNoMemo;
