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

/**
 * General Ledger — every posted journal line across ALL accounts, grouped by
 * account with per-account running balance, plus grand totals. Previously the
 * only ledger view required picking one account first (and rendered nothing
 * until you did). Built against transactions + journal_entries + accounts.
 */
interface GlRow {
  id: string;
  accountCode: string;
  accountNameAr: string;
  accountNameEn: string | null;
  accountType: string;
  date: string;
  reference: string | null;
  description: string | null;
  debit: number;
  credit: number;
  /** Per-account running balance after this line (debit +credit −). */
  balance: number;
}

export const GeneralLedgerReport: React.FC = () => {
  const { t } = useTranslation();
  const canView = usePermission('reports.view');
  const canExport = usePermission('reports.export');
  const activeCompany = useAppStore((s) => s.activeCompany);
  const branding = useReportBranding();
  const direction = useAppStore((s) => s.language) === 'en' ? 'ltr' : 'rtl';
  const { formatCurrency } = useFormatters(activeCompany?.id || '');

  const [rows, setRows] = useState<GlRow[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [accountFilter, setAccountFilter] = useState('');
  const [showFilters, setShowFilters] = useState(false);

  const load = useCallback(async () => {
    if (!activeCompany?.id) return;
    setIsLoading(true);
    setLoadError(null);
    try {
      const adapter = await getDbAdapter();
      // Every joined tenant table carries company_id = $1: the Electron
      // raw-SQL tenant gate rejects the whole query otherwise (accounts was
      // unscoped here — the report silently rendered empty on desktop).
      // Window guard via CTE: opening balance carried in only when fromDate
      // set. Ordered per account for a correct running balance.
      const result = await adapter.query(
        `WITH scoped AS (
           SELECT je.id, je.account_id, a.code AS account_code, a.name_ar AS account_name_ar, a.name_en AS account_name_en,
                  a.type AS account_type, t.date, t.reference, t.description, je.debit, je.credit
             FROM journal_entries je
             JOIN transactions t ON t.id = je.transaction_id
             JOIN accounts a ON a.id = je.account_id
            WHERE je.company_id = $1::uuid
              AND t.company_id = $1::uuid
              AND a.company_id = $1::uuid
              AND t.status = 'posted' AND t.deleted_at IS NULL
              AND ($3::date IS NULL OR t.date <= $3::date)
         )
         SELECT id, account_code, account_name_ar, account_name_en, account_type, date, reference, description, debit, credit,
                SUM(debit - credit) OVER (PARTITION BY account_code ORDER BY date, id ROWS UNBOUNDED PRECEDING) AS balance
           FROM scoped
          WHERE ($2::date IS NULL OR date >= $2::date)
          ORDER BY account_code, date, id`,
        [activeCompany.id, fromDate || null, toDate || null]
      );
      if (result.success === false) {
        // Surface gate/DB failures instead of masquerading as "no data".
        setLoadError(result.error || t('reports.loadFailed', { default: 'تعذّر تحميل البيانات' }));
        setRows([]);
        return;
      }
      const dbRows = (result.rows || []) as Record<string, unknown>[];
      const mapped: GlRow[] = dbRows.map((r) => ({
        id: String(r.id),
        accountCode: String(r.account_code ?? ''),
        accountNameAr: String(r.account_name_ar ?? ''),
        accountNameEn: r.account_name_en ? String(r.account_name_en) : null,
        accountType: String(r.account_type ?? ''),
        date: r.date ? String(r.date).slice(0, 10) : '',
        reference: r.reference ? String(r.reference) : null,
        description: r.description ? String(r.description) : null,
        debit: Number(r.debit) || 0,
        credit: Number(r.credit) || 0,
        balance: Number(r.balance) || 0,
      }));
      setRows(mapped);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : String(e));
      setRows([]);
    } finally {
      setIsLoading(false);
    }
  }, [activeCompany?.id, fromDate, toDate, t]);

  useEffect(() => { void load(); }, [load]);

  const filtered = useMemo(() => {
    const q = accountFilter.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((r) => `${r.accountCode} ${r.accountNameAr} ${r.accountNameEn ?? ''}`.toLowerCase().includes(q));
  }, [rows, accountFilter]);

  const totals = useMemo(() => filtered.reduce((acc, r) => { acc.debit += r.debit; acc.credit += r.credit; acc.count += 1; return acc; }, { debit: 0, credit: 0, count: 0 }), [filtered]);
  const accountCount = useMemo(() => new Set(filtered.map((r) => r.accountCode)).size, [filtered]);

  const resetFilters = () => { setFromDate(''); setToDate(''); setAccountFilter(''); };

  const reportColumns = useMemo<ReportColumnDef[]>(() => [
    { key: 'accountCode', header: t('accounting.accountCode', { default: 'كود الحساب' }) },
    { key: 'accountNameAr', header: t('accounting.accountName', { default: 'اسم الحساب' }) },
    { key: 'accountType', header: t('accounting.accountType', { default: 'نوع الحساب' }) },
    { key: 'date', header: t('common.date', { default: 'التاريخ' }) },
    { key: 'reference', header: t('accounting.reference', { default: 'المرجع' }) },
    { key: 'description', header: t('accounting.description', { default: 'البيان' }) },
    { key: 'debit', header: t('accounting.debit', { default: 'مدين' }), format: 'money', align: 'end' },
    { key: 'credit', header: t('accounting.credit', { default: 'دائن' }), format: 'money', align: 'end' },
    { key: 'balance', header: t('accounting.balance', { default: 'الرصيد' }), format: 'money', align: 'end' },
  ], [t]);

  const buildSpec = useCallback((): ReportSpec => ({
    branding, columns: reportColumns, rows: filtered.map((r) => ({ ...r, reference: r.reference ?? '', description: r.description ?? '' })),
    totals: { label: t('common.total', { default: 'الإجمالي' }), values: { debit: totals.debit, credit: totals.credit } },
    meta: { title: t('reports.generalLedger.title', { default: 'تقرير الأستاذ العام' }), subtitle: activeCompany?.name, direction, periodLabel: `${t('reports.fromDate', { default: 'من' })}: ${fromDate || '—'} — ${t('reports.toDate', { default: 'إلى' })}: ${toDate || '—'}` },
    filename: `general_ledger_${new Date().toISOString().slice(0, 10)}`,
  }), [t, activeCompany?.name, branding, direction, reportColumns, filtered, totals, fromDate, toDate]);

  const tableColumns = useMemo(() => [
    { key: 'accountCode', header: t('accounting.accountCode', { default: 'كود الحساب' }), mobile: 'subtitle' as const },
    { key: 'accountNameAr', header: t('accounting.accountName', { default: 'اسم الحساب' }), mobile: 'title' as const },
    { key: 'date', header: t('common.date', { default: 'التاريخ' }) },
    { key: 'reference', header: t('accounting.reference', { default: 'المرجع' }), render: (r: GlRow) => r.reference ?? '—' },
    { key: 'description', header: t('accounting.description', { default: 'البيان' }), render: (r: GlRow) => r.description ?? '—' },
    { key: 'debit', header: t('accounting.debit', { default: 'مدين' }), align: 'right' as const, render: (r: GlRow) => formatCurrency(r.debit) },
    { key: 'credit', header: t('accounting.credit', { default: 'دائن' }), align: 'right' as const, render: (r: GlRow) => formatCurrency(r.credit) },
    { key: 'balance', header: t('accounting.balance', { default: 'الرصيد' }), align: 'right' as const, render: (r: GlRow) => formatCurrency(r.balance) },
  ], [t, formatCurrency]);

  if (!canView) return <EmptyState title={t('reports.noPermission', { default: 'لا تملك صلاحية عرض التقارير' })} />;

  return (
    <div className="space-y-6" dir={direction}>
      <PageHeader
        title={t('reports.generalLedger.title', { default: 'تقرير الأستاذ العام' })}
        subtitle={t('reports.generalLedger.desc', { default: 'كل القيود المرحّلة عبر كل الحسابات مع رصيد تراكمي لكل حساب' })}
        actions={canExport ? (
          <div className="flex gap-2">
            <Button size="sm" variant="outline" leftIcon={<FileSpreadsheet size={16} />} onClick={() => exportReportExcel(buildSpec())}>{t('common.excel', { default: 'Excel' })}</Button>
            <Button size="sm" variant="outline" leftIcon={<FileDown size={16} />} onClick={() => exportReportPdf(buildSpec())}>{t('common.pdf', { default: 'PDF' })}</Button>
          </div>
        ) : null}
      />
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Kpi label={t('reports.totalLines', { default: 'عدد السطور' })} value={String(totals.count)} />
        <Kpi label={t('reports.accounts', { default: 'عدد الحسابات' })} value={String(accountCount)} />
        <Kpi label={t('accounting.debit', { default: 'مدين' })} value={formatCurrency(totals.debit)} />
        <Kpi label={t('accounting.credit', { default: 'دائن' })} value={formatCurrency(totals.credit)} />
      </div>
      <Card className="p-4">
        <div className="flex items-center justify-between mb-3">
          <button type="button" className="inline-flex items-center gap-2 text-sm font-semibold" onClick={() => setShowFilters((v) => !v)}><Filter size={16} />{t('common.filter', { default: 'فلترة' })}</button>
          <Button size="sm" variant="ghost" leftIcon={<RotateCcw size={14} />} onClick={resetFilters}>{t('table.reset', { default: 'إعادة ضبط' })}</Button>
        </div>
        {showFilters && (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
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
            : <DynamicTable tableKey="reports.generalLedger" data={filtered} columns={tableColumns} keyExtractor={(r) => r.id} />}
      </Card>
    </div>
  );
};

function Kpi({ label, value }: { label: string; value: string }) { return <Card className="p-3"><div className="text-xs text-zinc-500">{label}</div><div className="text-lg font-bold tabular-nums">{value}</div></Card>; }

export default GeneralLedgerReport;
