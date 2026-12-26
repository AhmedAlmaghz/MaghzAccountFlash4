import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { FileSpreadsheet, FileDown, RotateCcw, Filter } from 'lucide-react';
import { Card, Button, PageHeader, DynamicTable } from '@/core/ui/components';
import { EmptyState } from '@/core/ui/components/EmptyState';
import { useAppStore } from '@/core/store';
import { getDbAdapter } from '@/core/database/adapters';
import { exportReportExcel, exportReportPdf, useReportBranding, type ReportColumnDef, type ReportSpec } from '@/core/reports';
import { useTranslation } from '@/core/i18n/useTranslation';
import { useFormatters } from '@/core/utils/useFormatters';
import { usePermission } from '@/modules/auth/hooks/usePermission';

/** Detailed cash-box report — every cash box with GL account + movement + balance. */
interface CashBoxRow {
  id: string;
  name: string;
  code: string | null;
  accountCode: string | null;
  accountNameAr: string | null;
  isActive: boolean;
  currentBalance: number;
  totalDebit: number;
  totalCredit: number;
  glBalance: number;
  movementCount: number;
  branchName: string | null;
  responsibleName: string | null;
}

export const CashBoxDetailedReport: React.FC = () => {
  const { t } = useTranslation();
  const canView = usePermission('reports.view');
  const canExport = usePermission('reports.export');
  const activeCompany = useAppStore((s) => s.activeCompany);
  const branding = useReportBranding();
  const direction = useAppStore((s) => s.language) === 'en' ? 'ltr' : 'rtl';
  const { formatCurrency } = useFormatters(activeCompany?.id || '');

  const [rows, setRows] = useState<CashBoxRow[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [nameFilter, setNameFilter] = useState('');
  const [activeOnly, setActiveOnly] = useState(false);
  const [showFilters, setShowFilters] = useState(false);

  const load = useCallback(async () => {
    if (!activeCompany?.id) return;
    setIsLoading(true);
    setLoadError(null);
    try {
      const adapter = await getDbAdapter();
      // Every joined tenant table is company-scoped (a/b/u in ON clauses,
      // tr in the subquery): the Electron raw-SQL tenant gate rejects the
      // whole statement otherwise and this report rendered empty.
      const result = await adapter.query(
        `SELECT cb.id, cb.name, cb.code, cb.is_active, cb.current_balance,
                a.code AS account_code, a.name_ar AS account_name_ar,
                b.name AS branch_name, u.full_name AS responsible_name,
                COALESCE(je.total_debit, 0) AS total_debit,
                COALESCE(je.total_credit, 0) AS total_credit,
                COALESCE(je.gl_balance, 0) AS gl_balance,
                COALESCE(je.movement_count, 0) AS movement_count
           FROM cash_boxes cb
           LEFT JOIN accounts a ON a.id = cb.account_id AND a.company_id = $1::uuid
           LEFT JOIN branches b ON b.id = cb.branch_id AND b.company_id = $1::uuid
           LEFT JOIN users u ON u.id = cb.responsible_user_id AND u.company_id = $1::uuid
           LEFT JOIN (
             SELECT je.account_id,
                    SUM(je.debit) AS total_debit, SUM(je.credit) AS total_credit,
                    SUM(je.debit - je.credit) AS gl_balance, COUNT(*)::int AS movement_count
               FROM journal_entries je
               JOIN transactions tr ON tr.id = je.transaction_id
              WHERE je.company_id = $1::uuid AND tr.company_id = $1::uuid AND tr.status = 'posted' AND tr.deleted_at IS NULL
              GROUP BY je.account_id
           ) je ON je.account_id = cb.account_id
          WHERE cb.company_id = $1::uuid
          ORDER BY cb.name ASC`,
        [activeCompany.id]
      );
      if (result.success === false) {
        setLoadError(result.error || t('reports.loadFailed', { default: 'تعذّر تحميل البيانات' }));
        setRows([]);
        return;
      }
      const dbRows = (result.rows || []) as Record<string, unknown>[];
      const mapped: CashBoxRow[] = dbRows.map((r) => ({
        id: String(r.id),
        name: String(r.name ?? ''),
        code: r.code ? String(r.code) : null,
        accountCode: r.account_code ? String(r.account_code) : null,
        accountNameAr: r.account_name_ar ? String(r.account_name_ar) : null,
        isActive: Boolean(r.is_active),
        currentBalance: Number(r.current_balance) || 0,
        totalDebit: Number(r.total_debit) || 0,
        totalCredit: Number(r.total_credit) || 0,
        glBalance: Number(r.gl_balance) || 0,
        movementCount: Number(r.movement_count) || 0,
        branchName: r.branch_name ? String(r.branch_name) : null,
        responsibleName: r.responsible_name ? String(r.responsible_name) : null,
      }));
      setRows(mapped);
    } catch (e) { setLoadError(e instanceof Error ? e.message : String(e)); setRows([]); } finally { setIsLoading(false); }
  }, [activeCompany?.id, t]);

  useEffect(() => { void load(); }, [load]);

  const filtered = useMemo(() => {
    const q = nameFilter.trim().toLowerCase();
    return rows.filter((r) => { if (q && !`${r.name} ${r.code ?? ''}`.toLowerCase().includes(q)) return false; if (activeOnly && !r.isActive) return false; return true; });
  }, [rows, nameFilter, activeOnly]);

  const totals = useMemo(() => filtered.reduce((acc, r) => { acc.currentBalance += r.currentBalance; acc.glBalance += r.glBalance; acc.totalDebit += r.totalDebit; acc.totalCredit += r.totalCredit; acc.count += 1; return acc; }, { currentBalance: 0, glBalance: 0, totalDebit: 0, totalCredit: 0, count: 0 }), [filtered]);

  const resetFilters = () => { setNameFilter(''); setActiveOnly(false); };

  const reportColumns = useMemo<ReportColumnDef[]>(() => [
    { key: 'name', header: t('accounting.cashBox', { default: 'الصندوق' }) },
    { key: 'code', header: t('common.code', { default: 'الكود' }) },
    { key: 'accountCode', header: t('accounting.accountCode', { default: 'كود الحساب' }) },
    { key: 'accountNameAr', header: t('accounting.account', { default: 'الحساب المحاسبي' }) },
    { key: 'currentBalance', header: t('accounting.balance', { default: 'الرصيد الحالي' }), format: 'money', align: 'end' },
    { key: 'totalDebit', header: t('accounting.debit', { default: 'مدين' }), format: 'money', align: 'end' },
    { key: 'totalCredit', header: t('accounting.credit', { default: 'دائن' }), format: 'money', align: 'end' },
    { key: 'glBalance', header: t('reports.glBalance', { default: 'رصيد دفتري' }), format: 'money', align: 'end' },
    { key: 'movementCount', header: t('reports.movementCount', { default: 'عدد الحركات' }), format: 'number', align: 'end' },
    { key: 'isActive', header: t('common.status', { default: 'الحالة' }) },
  ], [t]);

  const buildSpec = useCallback((): ReportSpec => ({
    branding, columns: reportColumns, rows: filtered.map((r) => ({ ...r })),
    totals: { label: t('common.total', { default: 'الإجمالي' }), values: { currentBalance: totals.currentBalance, glBalance: totals.glBalance, totalDebit: totals.totalDebit, totalCredit: totals.totalCredit } },
    meta: { title: t('reports.cashBoxDetailed.title', { default: 'تقرير الصناديق المفصّل' }), subtitle: activeCompany?.name, direction },
    filename: `cash_boxes_detailed_${new Date().toISOString().slice(0, 10)}`,
  }), [t, activeCompany?.name, branding, direction, reportColumns, filtered, totals]);

  const tableColumns = useMemo(() => [
    { key: 'name', header: t('accounting.cashBox', { default: 'الصندوق' }), mobile: 'title' as const },
    { key: 'code', header: t('common.code', { default: 'الكود' }) },
    { key: 'accountCode', header: t('accounting.accountCode', { default: 'كود الحساب' }), render: (r: CashBoxRow) => r.accountCode ? `${r.accountCode} ${r.accountNameAr ?? ''}` : '—' },
    { key: 'currentBalance', header: t('accounting.balance', { default: 'الرصيد' }), align: 'right' as const, render: (r: CashBoxRow) => formatCurrency(r.currentBalance) },
    { key: 'totalDebit', header: t('accounting.debit', { default: 'مدين' }), align: 'right' as const, render: (r: CashBoxRow) => formatCurrency(r.totalDebit) },
    { key: 'totalCredit', header: t('accounting.credit', { default: 'دائن' }), align: 'right' as const, render: (r: CashBoxRow) => formatCurrency(r.totalCredit) },
    { key: 'glBalance', header: t('reports.glBalance', { default: 'رصيد دفتري' }), align: 'right' as const, render: (r: CashBoxRow) => formatCurrency(r.glBalance) },
    { key: 'movementCount', header: t('reports.movementCount', { default: 'حركات' }), align: 'right' as const },
    { key: 'isActive', header: t('common.status', { default: 'الحالة' }), render: (r: CashBoxRow) => r.isActive ? t('common.active', { default: 'نشط' }) : t('common.inactive', { default: 'غير نشط' }) },
  ], [t, formatCurrency]);

  if (!canView) return <EmptyState title={t('reports.noPermission', { default: 'لا تملك صلاحية عرض التقارير' })} />;

  return (
    <div className="space-y-6" dir={direction}>
      <PageHeader
        title={t('reports.cashBoxDetailed.title', { default: 'تقرير الصناديق المفصّل' })}
        subtitle={t('reports.cashBoxDetailed.desc', { default: 'كل صندوق مع الحساب المحاسبي والرصيد والحركات' })}
        actions={canExport ? (
          <div className="flex gap-2">
            <Button size="sm" variant="outline" leftIcon={<FileSpreadsheet size={16} />} onClick={() => exportReportExcel(buildSpec())}>{t('common.excel', { default: 'Excel' })}</Button>
            <Button size="sm" variant="outline" leftIcon={<FileDown size={16} />} onClick={() => exportReportPdf(buildSpec())}>{t('common.pdf', { default: 'PDF' })}</Button>
          </div>
        ) : null}
      />
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Kpi label={t('reports.totalBoxes', { default: 'عدد الصناديق' })} value={String(totals.count)} />
        <Kpi label={t('accounting.balance', { default: 'إجمالي الرصيد' })} value={formatCurrency(totals.currentBalance)} />
        <Kpi label={t('reports.glBalance', { default: 'رصيد دفتري' })} value={formatCurrency(totals.glBalance)} />
        <Kpi label={t('accounting.debit', { default: 'مدين' })} value={formatCurrency(totals.totalDebit)} />
      </div>
      <Card className="p-4">
        <div className="flex items-center justify-between mb-3">
          <button type="button" className="inline-flex items-center gap-2 text-sm font-semibold" onClick={() => setShowFilters((v) => !v)}><Filter size={16} />{t('common.filter', { default: 'فلترة' })}</button>
          <Button size="sm" variant="ghost" leftIcon={<RotateCcw size={14} />} onClick={resetFilters}>{t('table.reset', { default: 'إعادة ضبط' })}</Button>
        </div>
        {showFilters && (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <label className="text-sm"><span className="block text-xs font-semibold text-zinc-500 mb-1">{t('accounting.cashBox', { default: 'الصندوق' })}</span><input value={nameFilter} onChange={(e) => setNameFilter(e.target.value)} placeholder={t('common.search', { default: 'بحث' })} className="form-control w-full" /></label>
            <label className="inline-flex items-center gap-2 text-sm mt-5"><input type="checkbox" checked={activeOnly} onChange={(e) => setActiveOnly(e.target.checked)} />{t('common.activeOnly', { default: 'نشط فقط' })}</label>
          </div>
        )}
      </Card>
      {loadError && <Card className="p-3 bg-rose-50 dark:bg-rose-900/20 text-rose-600">{loadError}</Card>}
      <Card className="p-0">
        {isLoading ? <div className="p-6 text-sm text-zinc-500">{t('common.loading', { default: 'جارٍ التحميل…' })}</div>
          : filtered.length === 0 ? <EmptyState icon="inbox" title={t('common.noData', { default: 'لا توجد بيانات' })} />
            : <DynamicTable tableKey="reports.cashBoxDetailed" data={filtered} columns={tableColumns} keyExtractor={(r) => r.id} />}
      </Card>
    </div>
  );
};

function Kpi({ label, value }: { label: string; value: string }) { return <Card className="p-3"><div className="text-xs text-zinc-500">{label}</div><div className="text-lg font-bold tabular-nums">{value}</div></Card>; }

export default CashBoxDetailedReport;
