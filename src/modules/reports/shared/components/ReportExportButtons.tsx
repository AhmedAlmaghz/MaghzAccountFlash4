import { Download, FileDown, Printer } from 'lucide-react';
import { Button } from '@/core/ui/components';
import { useTranslation } from '@/core/i18n/useTranslation';
import { exportReportExcel, exportReportPdf, exportReportHtml, printReportHtml, type ReportSpec } from '@/core/reports';

export interface ReportExportButtonsProps {
  spec: () => ReportSpec | null;
  onError?: (msg: string) => void;
  printEnabled?: boolean;
}

export function ReportExportButtons({ spec, onError, printEnabled = true }: ReportExportButtonsProps) {
  const { t } = useTranslation();

  /**
   * Resolve the spec once, bail safely on null, and **await** async exporters
   * (`exportReportExcel`/`exportReportPdf` return promises). The previous
   * version called `spec()!` + fired-and-forgot, so async failures never
   * reached `onError`.
   */
  const handle = async (fn: (s: ReportSpec) => unknown | Promise<unknown>) => {
    const s = spec();
    if (!s) return;
    try {
      await fn(s);
    } catch (e) {
      onError?.(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="flex items-center gap-2 flex-wrap">
      <Button size="sm" variant="outline" onClick={() => void handle((s) => exportReportHtml(s))}>
        <Download size={14} /> {t('common.exportHtml', { default: 'HTML' })}
      </Button>
      <Button size="sm" variant="outline" onClick={() => void handle((s) => exportReportExcel(s))}>
        <FileDown size={14} /> {t('common.excel', { default: 'Excel' })}
      </Button>
      <Button size="sm" variant="outline" onClick={() => void handle((s) => exportReportPdf(s))}>
        <Download size={14} /> {t('common.pdf', { default: 'PDF' })}
      </Button>
      {printEnabled && (
        <Button size="sm" variant="outline" onClick={() => void handle((s) => printReportHtml(s))} aria-label={t('common.print', { default: 'طباعة' })}>
          <Printer size={14} />
        </Button>
      )}
    </div>
  );
}
