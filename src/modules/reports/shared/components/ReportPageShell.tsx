import { type ReactNode } from 'react';
import { FileDown, RotateCcw, Printer, FileSpreadsheet } from 'lucide-react';
import { Button, PageHeader, Card } from '@/core/ui/components';
import { EmptyState } from '@/core/ui/components/EmptyState';
import { useTranslation } from '@/core/i18n/useTranslation';
import { type ReportSpec } from '@/core/reports';
import { exportReportExcel, exportReportPdf, printReportHtml } from '@/core/reports';

export interface ReportPageShellProps {
  title: string;
  subtitle?: string;
  /** Build a ReportSpec for export; `null` disables export. */
  exportData?: () => ReportSpec | null;
  children: ReactNode;
  showRefresh?: boolean;
  refresh: () => void;
  isLoading?: boolean;
  isReady?: boolean;
  periodLabel?: string;
  /** Allow `reports.export` gating by the caller. */
  canExport?: boolean;
}

/**
 * Shared report shell. The previous `exportData` button called `exportData()`
 * and discarded the result (a no-op). We now actually build the spec and run
 * Excel + PDF + print, awaiting async exporters, and translate all labels.
 */
export function ReportPageShell({
  title, subtitle, exportData, children, showRefresh, refresh, isLoading, isReady, periodLabel, canExport = true,
}: ReportPageShellProps) {
  const { t } = useTranslation();

  const runExport = async (kind: 'excel' | 'pdf' | 'print') => {
    const spec = exportData?.();
    if (!spec) return;
    try {
      if (kind === 'excel') await exportReportExcel(spec);
      else if (kind === 'pdf') await exportReportPdf(spec);
      else printReportHtml(spec);
    } catch {
      /* caller surfaces errors; shell stays quiet */
    }
  };

  return (
    <div className="animate-fade-in space-y-4">
      <PageHeader title={title} subtitle={subtitle} />
      <Card className="flex flex-wrap items-center gap-2">
        {showRefresh && (
          <Button size="sm" variant="outline" onClick={refresh} disabled={isLoading}>
            <RotateCcw size={14} /> {periodLabel ?? t('common.refresh', { default: 'تحديث' })}
          </Button>
        )}
        <div className="ms-auto flex gap-2 flex-wrap">
          {exportData && canExport && (
            <>
              <Button size="sm" variant="outline" disabled={!isReady} onClick={() => void runExport('excel')}>
                <FileSpreadsheet size={14} /> {t('common.excel', { default: 'Excel' })}
              </Button>
              <Button size="sm" variant="outline" disabled={!isReady} onClick={() => void runExport('pdf')}>
                <FileDown size={14} /> {t('common.pdf', { default: 'PDF' })}
              </Button>
              <Button size="sm" variant="outline" disabled={!isReady} onClick={() => void runExport('print')} aria-label={t('common.print', { default: 'طباعة' })}>
                <Printer size={14} />
              </Button>
            </>
          )}
        </div>
      </Card>
      {isLoading && <div className="py-8 flex justify-center"><RotateCcw className="animate-spin" /></div>}
      {!isLoading && !isReady && <EmptyState icon="inbox" title={title} description={t('common.noData', { default: 'لا توجد بيانات' })} />}
      {children}
    </div>
  );
}

export default ReportPageShell;
