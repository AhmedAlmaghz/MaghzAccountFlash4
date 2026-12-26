import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { FileSpreadsheet, FileDown, RotateCcw, Filter, CheckCircle2, AlertTriangle } from 'lucide-react';
import { Card, Button, PageHeader, DynamicTable } from '@/core/ui/components';
import { EmptyState } from '@/core/ui/components/EmptyState';
import { useAppStore } from '@/core/store';
import { getDbAdapter } from '@/core/database/adapters';
import { exportReportExcel, exportReportPdf, useReportBranding, type ReportColumnDef, type ReportSpec } from '@/core/reports';
import { useTranslation } from '@/core/i18n/useTranslation';
import { useFormatters } from '@/core/utils/useFormatters';
import { usePermission } from '@/modules/auth/hooks/usePermission';

/** Detailed journal-entries report — one row per entry with account + balance check. */
interface JeLineRow {
  id: string;
  transactionId: string;
  date: string;
  reference: string | null;
  description: string | null;
  status: string;
  totalAmount: number;
  accountCode: string;
  accountNameAr: string;
  accountNameEn: string | null;
  accountType: string;
  debit: number;
  credit: number;
}

export const JournalEntryDetailedReport: React.FC = () => {
  const { t } = useTranslation();
  const canView = usePermission('reports.view');
  const canExport = usePermission('reports.export');
  const activeCompany = useAppStore((s) => s.activeCompany);
  const branding = useReportBranding();
  const direction = useAppStore((s) => s.language) === 'en' ? 'ltr' : 'rtl';
  const { formatCurrency } = useFormatters(activeCompany?.id || '');

  const [rows, setRows] = useState<JeLineRow[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [accountFilter, setAccountFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'draft' | 'posted'>('all');
  const [showFilters, setShowFilters] = useState(false);

  const load = useCallback(async () => {
    if (!activeCompany?.id) return;
    setIsLoading(true);
    setLoadError(null);
    try {
      const adapter = await getDbAdapter();
      const result = await adapter.query(
        `SELECT je.id, je.transaction_id, t.date::text AS date, t.reference, t.description, t.status, t.total_amount,
                a.code AS account_code, a.name_ar AS account_name_ar, a.name_en AS account_name_en, a.type AS account_type,
                je.debit, je.credit
           FROM journal_entries je
           JOIN transactions t ON t.id = je.transaction_id
           JOIN accounts a ON a.id = je.account_id
          WHERE je.company_id = $1::uuid AND t.company_id = $1::uuid AND a.company_id = $1::uuid AND t.deleted_at IS NULL
            AND ($2::date IS NULL OR t.date >= $2::date)
            AND ($3::date IS NULL OR t.date <= $3::date)
          ORDER BY t.date DESC, je.transaction_id, je.id`,
        [activeCompany.id, fromDate || null, toDate || null]
      );
      if (result.success === false) {
        // Surface gate/DB failures instead of masquerading as "no data"
        // (the unscoped accounts join was rejected by the tenant gate and
        // rendered this report silently empty on desktop).
        setLoadError(result.error || t('reports.loadFailed', { default: 'تعذّر تحميل البيانات' }));
        setRows([]);
        return;
      }
      const dbRows = (result.rows || []) as Record<string, unknown>[];
      const mapped: JeLineRow[] = dbRows.map((r) => ({
        id: String(r.id),
        transactionId: String(r.transaction_id),
        date: r.date ? String(r.date).slice(0, 10) : '',
        reference: r.reference ? String(r.reference) : null,
        description: r.description ? String(r.description) : null,
        status: String(r.status ?? 'draft'),
        totalAmount: Number(r.total_amount) || 0,
        accountCode: String(r.account_code ?? ''),
        accountNameAr: String(r.account_name_ar ?? ''),
        accountNameEn: r.account_name_en ? String(r.account_name_en) : null,
        accountType: String(r.account_type ?? ''),
        debit: Number(r.debit) || 0,
        credit: Number(r.credit) || 0,
      }));
      setRows(mapped);
    } catch (e) { setLoadError(e instanceof Error ? e.message : String(e)); setRows([]); } finally { setIsLoading(false); }
  }, [activeCompany?.id, fromDate, toDate, t]);

  useEffect(() => { void load(); }, [load]);

  const filtered = useMemo(() => {
    const q = accountFilter.trim().toLowerCase();
    return rows.filter((r) => {
      if (statusFilter !== 'all' && r.status !== statusFilter) return false;
      if (q && !`${r.accountCode} ${r.accountNameAr} ${r.accountNameEn ?? ''} ${r.reference ?? ''}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [rows, statusFilter, accountFilter]);

  const totals = useMemo(() => {
    const debit = filtered.reduce((s, r) => s + r.debit, 0);
    const credit = filtered.reduce((s, r) => s + r.credit, 0);
    return { debit, credit, balanced: Math.abs(debit - credit) < 0.01, count: filtered.length, entries: new Set(filtered.map((r) => r.transactionId)).size };
  }, [filtered]);

  const resetFilters = () => { setFromDate(''); setToDate(''); setAccountFilter(''); setStatusFilter('all'); };

  const reportColumns = useMemo<ReportColumnDef[]>(() => [
    { key: 'date', header: t('common.date', { default: 'التاريخ' }) },
    { key: 'reference', header: t('accounting.reference', { default: 'المرجع' }) },
    { key: 'description', header: t('accounting.description', { default: 'البيان' }) },
    { key: 'status', header: t('common.status', { default: 'الحالة' }) },
    { key: 'accountCode', header: t('accounting.accountCode', { default: 'كود الحساب' }) },
    { key: 'accountNameAr', header: t('accounting.account', { default: 'الحساب' }) },
    { key: 'accountType', header: t('accounting.accountType', { default: 'نوع الحساب' }) },
    { key: 'debit', header: t('accounting.debit', { default: 'مدين' }), format: 'money', align: 'end' },
    { key: 'credit', header: t('accounting.credit', { default: 'دائن' }), format: 'money', align: 'end' },
  ], [t]);

  const buildSpec = useCallback((): ReportSpec => ({
    branding, columns: reportColumns, rows: filtered.map((r) => ({ ...r, reference: r.reference ?? '', description: r.description ?? '' })),
    totals: { label: t('common.total', { default: 'الإجمالي' }), values: { debit: totals.debit, credit: totals.credit } },
    meta: { title: t('reports.journalDetailed.title', { default: 'تقرير القيود المفصّل' }), subtitle: activeCompany?.name, direction },
    filename: `journal_entries_detailed_${new Date().toISOString().slice(0, 10)}`,
  }), [t, activeCompany?.name, branding, direction, reportColumns, filtered, totals]);

  const tableColumns = useMemo(() => [
    { key: 'date', header: t('common.date', { default: 'التاريخ' }) },
    { key: 'reference', header: t('accounting.reference', { default: 'المرجع' }), mobile: 'subtitle' as const, render: (r: JeLineRow) => r.reference ?? '—' },
    { key: 'description', header: t('accounting.description', { default: 'البيان' }), render: (r: JeLineRow) => r.description ?? '—' },
    { key: 'status', header: t('common.status', { default: 'الحالة' }) },
    { key: 'accountCode', header: t('accounting.accountCode', { default: 'كود الحساب' }) },
    { key: 'accountNameAr', header: t('accounting.account', { default: 'الحساب' }), mobile: 'title' as const },
    { key: 'debit', header: t('accounting.debit', { default: 'مدين' }), align: 'right' as const, render: (r: JeLineRow) => formatCurrency(r.debit) },
    { key: 'credit', header: t('accounting.credit', { default: 'دائن' }), align: 'right' as const, render: (r: JeLineRow) => formatCurrency(r.credit) },
  ], [t, formatCurrency]);

  if (!canView) return <EmptyState title={t('reports.noPermission', { default: 'لا تملك صلاحية عرض التقارير' })} />;

  return (
    <div className="space-y-6" dir={direction}>
      <PageHeader
        title={t('reports.journalDetailed.title', { default: 'تقرير القيود المفصّل' })}
        subtitle={t('reports.journalDetailed.desc', { default: 'كل أسطر القيود مع الحساب والمرجع والمدين/الدائن + فحص التوازن' })}
        actions={canExport ? (
          <div className="flex gap-2">
            <Button size="sm" variant="outline" leftIcon={<FileSpreadsheet size={16} />} onClick={() => exportReportExcel(buildSpec())}>{t('common.excel', { default: 'Excel' })}</Button>
            <Button size="sm" variant="outline" leftIcon={<FileDown size={16} />} onClick={() => exportReportPdf(buildSpec())}>{t('common.pdf', { default: 'PDF' })}</Button>
          </div>
        ) : null}
      />
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Kpi label={t('reports.totalLines', { default: 'عدد السطور' })} value={String(totals.count)} />
        <Kpi label={t('reports.totalEntries', { default: 'عدد القيود' })} value={String(totals.entries)} />
        <Kpi label={t('accounting.debit', { default: 'مدين' })} value={formatCurrency(totals.debit)} />
        <Kpi label={t('accounting.credit', { default: 'دائن' })} value={formatCurrency(totals.credit)} />
      </div>
      <div className={`flex items-center gap-2 text-sm font-semibold rounded-lg p-3 ${totals.balanced ? 'bg-emerald-50 dark:bg-emerald-900/20 text-emerald-700 dark:text-emerald-300' : 'bg-rose-50 dark:bg-rose-900/20 text-rose-700 dark:text-rose-300'}`}>
        {totals.balanced ? <CheckCircle2 size={16} /> : <AlertTriangle size={16} />}
        {totals.balanced ? t('accounting.balanced', { default: 'القيود متوازنة (مدين = دائن)' }) : t('accounting.unbalanced', { default: 'غير متوازن!' })}
      </div>
      <Card className="p-4">
        <div className="flex items-center justify-between mb-3">
          <button type="button" className="inline-flex items-center gap-2 text-sm font-semibold" onClick={() => setShowFilters((v) => !v)}><Filter size={16} />{t('common.filter', { default: 'فلترة' })}</button>
          <Button size="sm" variant="ghost" leftIcon={<RotateCcw size={14} />} onClick={resetFilters}>{t('table.reset', { default: 'إعادة ضبط' })}</Button>
        </div>
        {showFilters && (
          <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
            <label className="text-sm"><span className="block text-xs font-semibold text-zinc-500 mb-1">{t('common.status', { default: 'الحالة' })}</span><select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as 'all' | 'draft' | 'posted')} className="form-control w-full"><option value="all">{t('common.all', { default: 'الكل' })}</option><option value="draft">{t('sales.status.draft', { default: 'مسودة' })}</option><option value="posted">{t('sales.status.posted', { default: 'مرحّل' })}</option></select></label>
            <label className="text-sm"><span className="block text-xs font-semibold text-zinc-500 mb-1">{t('reports.fromDate', { default: 'من' })}</span><input type="date" value={fromDate} onChange={(e) => setFromDate(e.target.value)} className="form-control w-full" /></label>
            <label className="text-sm"><span className="block text-xs font-semibold text-zinc-500 mb-1">{t('reports.toDate', { default: 'إلى' })}</span><input type="date" value={toDate} onChange={(e) => setToDate(e.target.value)} className="form-control w-full" /></label>
            <label className="text-sm"><span className="block text-xs font-semibold text-zinc-500 mb-1">{t('accounting.account', { default: 'الحساب' })}</span><input value={accountFilter} onChange={(e) => setAccountFilter(e.target.value)} placeholder={t('common.search', { default: 'بحث' })} className="form-control w-full" /></label>
          </div>
        )}
      </Card>
      {loadError && <Card className="p-3 bg-rose-50 dark:bg-rose-900/20 text-rose-600">{loadError}</Card>}
      <Card className="p-0">
        {isLoading ? <div className="p-6 text-sm text-zinc-500">{t('common.loading', { default: 'جارٍ التحميل…' })}</div>
          : filtered.length === 0 ? <EmptyState icon="inbox" title={t('common.noData', { default: 'لا توجد بيانات' })} />
            : <DynamicTable tableKey="reports.journalDetailed" data={filtered} columns={tableColumns} keyExtractor={(r) => r.id} />}
      </Card>
    </div>
  );
};

function Kpi({ label, value }: { label: string; value: string }) { return <Card className="p-3"><div className="text-xs text-zinc-500">{label}</div><div className="text-lg font-bold tabular-nums">{value}</div></Card>; }

export default JournalEntryDetailedReport;
