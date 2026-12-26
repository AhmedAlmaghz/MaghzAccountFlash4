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

/** Detailed vouchers — receipt + payment in one list, full fields + totals. */
interface VoucherRow {
  id: string;
  voucherType: 'receipt' | 'payment';
  voucherNumber: string;
  date: string;
  partyName: string;
  expenseAccountName: string | null;
  invoiceNumber: string | null;
  status: string;
  paymentMethod: string;
  currencyCode: string;
  amount: number;
  amountApplied: number;
  baseCurrencyAmount: number;
  baseCurrencyApplied: number;
  checkNumber: string | null;
  checkDate: string | null;
  cashBoxName: string | null;
  reference: string | null;
  notes: string | null;
}

export const VoucherDetailedReport: React.FC = () => {
  const { t } = useTranslation();
  const canView = usePermission('reports.view');
  const canExport = usePermission('reports.export');
  const activeCompany = useAppStore((s) => s.activeCompany);
  const branding = useReportBranding();
  const direction = useAppStore((s) => s.language) === 'en' ? 'ltr' : 'rtl';
  const { formatCurrency } = useFormatters(activeCompany?.id || '');

  const [rows, setRows] = useState<VoucherRow[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [typeFilter, setTypeFilter] = useState<'all' | 'receipt' | 'payment'>('all');
  const [partyFilter, setPartyFilter] = useState('');
  const [showFilters, setShowFilters] = useState(false);

  const load = useCallback(async () => {
    if (!activeCompany?.id) return;
    setIsLoading(true);
    setLoadError(null);
    try {
      const adapter = await getDbAdapter();
      // Every joined tenant table is company-scoped in its ON clause
      // (c/si/cb/s/ea/pi): the Electron raw-SQL tenant gate rejects the
      // whole statement otherwise and this report rendered empty.
      const sql = `
        SELECT v.id, 'receipt'::text AS voucher_type, v.voucher_number, v.date::text AS date,
               COALESCE(c.name, '') AS party_name, NULL::text AS expense_account_name,
               si.invoice_number AS invoice_number, v.status, v.payment_method, v.currency_code,
               v.amount, v.amount_applied, v.base_currency_amount, v.base_currency_applied,
               v.check_number, v.check_date::text AS check_date, cb.name AS cash_box_name, v.reference, v.notes,
               $1::uuid AS company_id
          FROM receipt_vouchers v
          LEFT JOIN customers c ON c.id = v.customer_id AND c.company_id = $1::uuid
          LEFT JOIN sales_invoices si ON si.id = v.invoice_id AND si.company_id = $1::uuid
          LEFT JOIN cash_boxes cb ON cb.id = v.cash_box_id AND cb.company_id = $1::uuid
         WHERE v.company_id = $1::uuid AND v.deleted_at IS NULL AND ($2::date IS NULL OR v.date >= $2::date) AND ($3::date IS NULL OR v.date <= $3::date)
        UNION ALL
        SELECT v.id, 'payment'::text, v.voucher_number, v.date::text,
               COALESCE(s.name, ''), ea.name_ar, pi.invoice_number, v.status, v.payment_method, v.currency_code,
               v.amount, v.amount_applied, v.base_currency_amount, v.base_currency_applied,
               v.check_number, v.check_date::text, cb.name, v.reference, v.notes,
               $1::uuid
          FROM payment_vouchers v
          LEFT JOIN suppliers s ON s.id = v.supplier_id AND s.company_id = $1::uuid
          LEFT JOIN accounts ea ON ea.id = v.expense_account_id AND ea.company_id = $1::uuid
          LEFT JOIN purchase_invoices pi ON pi.id = v.invoice_id AND pi.company_id = $1::uuid
          LEFT JOIN cash_boxes cb ON cb.id = v.cash_box_id AND cb.company_id = $1::uuid
         WHERE v.company_id = $1::uuid AND v.deleted_at IS NULL AND ($2::date IS NULL OR v.date >= $2::date) AND ($3::date IS NULL OR v.date <= $3::date)
        ORDER BY date DESC, voucher_number DESC`;
      const result = await adapter.query(sql, [activeCompany.id, fromDate || null, toDate || null]);
      if (result.success === false) {
        setLoadError(result.error || t('reports.loadFailed', { default: 'تعذّر تحميل البيانات' }));
        setRows([]);
        return;
      }
      const dbRows = (result.rows || []) as Record<string, unknown>[];
      const mapped: VoucherRow[] = dbRows.map((r) => ({
        id: `${String(r.voucher_type)}-${String(r.id)}`,
        voucherType: String(r.voucher_type) as 'receipt' | 'payment',
        voucherNumber: String(r.voucher_number ?? ''),
        date: r.date ? String(r.date).slice(0, 10) : '',
        partyName: String(r.party_name ?? ''),
        expenseAccountName: r.expense_account_name ? String(r.expense_account_name) : null,
        invoiceNumber: r.invoice_number ? String(r.invoice_number) : null,
        status: String(r.status ?? 'draft'),
        paymentMethod: String(r.payment_method ?? 'cash'),
        currencyCode: String(r.currency_code ?? 'YER'),
        amount: Number(r.amount) || 0,
        amountApplied: Number(r.amount_applied) || 0,
        baseCurrencyAmount: Number(r.base_currency_amount) || 0,
        baseCurrencyApplied: Number(r.base_currency_applied) || 0,
        checkNumber: r.check_number ? String(r.check_number) : null,
        checkDate: r.check_date ? String(r.check_date).slice(0, 10) : null,
        cashBoxName: r.cash_box_name ? String(r.cash_box_name) : null,
        reference: r.reference ? String(r.reference) : null,
        notes: r.notes ? String(r.notes) : null,
      }));
      setRows(mapped);
    } catch (e) { setLoadError(e instanceof Error ? e.message : String(e)); setRows([]); } finally { setIsLoading(false); }
  }, [activeCompany?.id, fromDate, toDate, t]);

  useEffect(() => { void load(); }, [load]);

  const filtered = useMemo(() => {
    const q = partyFilter.trim().toLowerCase();
    return rows.filter((r) => {
      if (typeFilter !== 'all' && r.voucherType !== typeFilter) return false;
      if (q && !`${r.partyName} ${r.voucherNumber}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [rows, typeFilter, partyFilter]);

  const totals = useMemo(() => filtered.reduce((acc, r) => {
    acc.amount += r.amount; acc.amountApplied += r.amountApplied; acc.baseCurrencyAmount += r.baseCurrencyAmount;
    acc.receipts += r.voucherType === 'receipt' ? r.amount : 0; acc.payments += r.voucherType === 'payment' ? r.amount : 0;
    acc.count += 1; return acc;
  }, { amount: 0, amountApplied: 0, baseCurrencyAmount: 0, receipts: 0, payments: 0, count: 0 }), [filtered]);

  const resetFilters = () => { setFromDate(''); setToDate(''); setTypeFilter('all'); setPartyFilter(''); };
  const typeLabel = useCallback((tp: string) => tp === 'receipt' ? t('accounting.receiptVoucher', { default: 'سند قبض' }) : t('accounting.paymentVoucher', { default: 'سند صرف' }), [t]);
  const methodLabel = useCallback((m: string) => m === 'bank' ? t('accounting.bank', { default: 'بنك' }) : m === 'check' ? t('accounting.check', { default: 'شيك' }) : t('accounting.cash', { default: 'نقدي' }), [t]);

  const reportColumns = useMemo<ReportColumnDef[]>(() => [
    { key: 'voucherType', header: t('common.type', { default: 'النوع' }) },
    { key: 'voucherNumber', header: t('accounting.voucherNumber', { default: 'رقم السند' }) },
    { key: 'date', header: t('common.date', { default: 'التاريخ' }) },
    { key: 'partyName', header: t('common.party', { default: 'الطرف' }) },
    { key: 'invoiceNumber', header: t('accounting.invoiceNumber', { default: 'الفاتورة' }) },
    { key: 'status', header: t('common.status', { default: 'الحالة' }) },
    { key: 'paymentMethod', header: t('common.paymentType', { default: 'طريقة الدفع' }) },
    { key: 'currencyCode', header: t('common.currency', { default: 'العملة' }) },
    { key: 'amount', header: t('common.amount', { default: 'المبلغ' }), format: 'money', align: 'end' },
    { key: 'amountApplied', header: t('accounting.amountApplied', { default: 'المخصص' }), format: 'money', align: 'end' },
    { key: 'baseCurrencyAmount', header: t('reports.baseCurrency', { default: 'المعادل' }), format: 'money', align: 'end' },
    { key: 'checkNumber', header: t('accounting.checkNumber', { default: 'رقم الشيك' }) },
    { key: 'cashBoxName', header: t('accounting.cashBox', { default: 'الصندوق' }) },
    { key: 'reference', header: t('common.reference', { default: 'المرجع' }) },
  ], [t]);

  const buildSpec = useCallback((): ReportSpec => ({
    branding, columns: reportColumns, rows: filtered.map((r) => ({ ...r, voucherType: typeLabel(r.voucherType), paymentMethod: methodLabel(r.paymentMethod), invoiceNumber: r.invoiceNumber ?? '', checkNumber: r.checkNumber ?? '', cashBoxName: r.cashBoxName ?? '', reference: r.reference ?? '' })),
    totals: { label: t('common.total', { default: 'الإجمالي' }), values: { amount: totals.amount, amountApplied: totals.amountApplied, receipts: totals.receipts, payments: totals.payments } },
    meta: { title: t('reports.voucherDetailed.title', { default: 'تقرير السندات المفصّل' }), subtitle: activeCompany?.name, direction },
    filename: `vouchers_detailed_${new Date().toISOString().slice(0, 10)}`,
  }), [t, activeCompany?.name, branding, direction, reportColumns, filtered, totals, typeLabel, methodLabel]);

  const tableColumns = useMemo(() => [
    { key: 'voucherType', header: t('common.type', { default: 'النوع' }), render: (r: VoucherRow) => typeLabel(r.voucherType) },
    { key: 'voucherNumber', header: t('accounting.voucherNumber', { default: 'رقم السند' }), mobile: 'title' as const },
    { key: 'date', header: t('common.date', { default: 'التاريخ' }) },
    { key: 'partyName', header: t('common.party', { default: 'الطرف' }) },
    { key: 'status', header: t('common.status', { default: 'الحالة' }) },
    { key: 'paymentMethod', header: t('common.paymentType', { default: 'طريقة الدفع' }), render: (r: VoucherRow) => methodLabel(r.paymentMethod) },
    { key: 'amount', header: t('common.amount', { default: 'المبلغ' }), align: 'right' as const, render: (r: VoucherRow) => formatCurrency(r.amount) },
    { key: 'amountApplied', header: t('accounting.amountApplied', { default: 'المخصص' }), align: 'right' as const, render: (r: VoucherRow) => formatCurrency(r.amountApplied) },
    { key: 'baseCurrencyAmount', header: t('reports.baseCurrency', { default: 'المعادل' }), align: 'right' as const, render: (r: VoucherRow) => formatCurrency(r.baseCurrencyAmount) },
    { key: 'cashBoxName', header: t('accounting.cashBox', { default: 'الصندوق' }), render: (r: VoucherRow) => r.cashBoxName ?? '—' },
    { key: 'reference', header: t('common.reference', { default: 'المرجع' }), render: (r: VoucherRow) => r.reference ?? '—' },
  ], [t, formatCurrency, typeLabel, methodLabel]);

  if (!canView) return <EmptyState title={t('reports.noPermission', { default: 'لا تملك صلاحية عرض التقارير' })} />;

  return (
    <div className="space-y-6" dir={direction}>
      <PageHeader
        title={t('reports.voucherDetailed.title', { default: 'تقرير السندات المفصّل' })}
        subtitle={t('reports.voucherDetailed.desc', { default: 'سندات القبض والصرف مع الطرف والمبلغ والمخصص والشيك والصندوق والمرجع' })}
        actions={canExport ? (
          <div className="flex gap-2">
            <Button size="sm" variant="outline" leftIcon={<FileSpreadsheet size={16} />} onClick={() => exportReportExcel(buildSpec())}>{t('common.excel', { default: 'Excel' })}</Button>
            <Button size="sm" variant="outline" leftIcon={<FileDown size={16} />} onClick={() => exportReportPdf(buildSpec())}>{t('common.pdf', { default: 'PDF' })}</Button>
          </div>
        ) : null}
      />
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Kpi label={t('reports.totalVouchers', { default: 'عدد السندات' })} value={String(totals.count)} />
        <Kpi label={t('common.amount', { default: 'المبلغ' })} value={formatCurrency(totals.amount)} />
        <Kpi label={t('accounting.receiptVoucher', { default: 'مقبوضات' })} value={formatCurrency(totals.receipts)} />
        <Kpi label={t('accounting.paymentVoucher', { default: 'مدفوعات' })} value={formatCurrency(totals.payments)} />
      </div>
      <Card className="p-4">
        <div className="flex items-center justify-between mb-3">
          <button type="button" className="inline-flex items-center gap-2 text-sm font-semibold" onClick={() => setShowFilters((v) => !v)}><Filter size={16} />{t('common.filter', { default: 'فلترة' })}</button>
          <Button size="sm" variant="ghost" leftIcon={<RotateCcw size={14} />} onClick={resetFilters}>{t('table.reset', { default: 'إعادة ضبط' })}</Button>
        </div>
        {showFilters && (
          <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
            <label className="text-sm"><span className="block text-xs font-semibold text-zinc-500 mb-1">{t('common.type', { default: 'النوع' })}</span><select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value as 'all' | 'receipt' | 'payment')} className="form-control w-full"><option value="all">{t('common.all', { default: 'الكل' })}</option><option value="receipt">{t('accounting.receiptVoucher', { default: 'سند قبض' })}</option><option value="payment">{t('accounting.paymentVoucher', { default: 'سند صرف' })}</option></select></label>
            <label className="text-sm"><span className="block text-xs font-semibold text-zinc-500 mb-1">{t('reports.fromDate', { default: 'من' })}</span><input type="date" value={fromDate} onChange={(e) => setFromDate(e.target.value)} className="form-control w-full" /></label>
            <label className="text-sm"><span className="block text-xs font-semibold text-zinc-500 mb-1">{t('reports.toDate', { default: 'إلى' })}</span><input type="date" value={toDate} onChange={(e) => setToDate(e.target.value)} className="form-control w-full" /></label>
            <label className="text-sm"><span className="block text-xs font-semibold text-zinc-500 mb-1">{t('common.party', { default: 'الطرف' })}</span><input value={partyFilter} onChange={(e) => setPartyFilter(e.target.value)} placeholder={t('common.search', { default: 'بحث' })} className="form-control w-full" /></label>
          </div>
        )}
      </Card>
      {loadError && <Card className="p-3 bg-rose-50 dark:bg-rose-900/20 text-rose-600">{loadError}</Card>}
      <Card className="p-0">
        {isLoading ? <div className="p-6 text-sm text-zinc-500">{t('common.loading', { default: 'جارٍ التحميل…' })}</div>
          : filtered.length === 0 ? <EmptyState icon="inbox" title={t('common.noData', { default: 'لا توجد بيانات' })} />
            : <DynamicTable tableKey="reports.voucherDetailed" data={filtered} columns={tableColumns} keyExtractor={(r) => r.id} />}
      </Card>
    </div>
  );
};

function Kpi({ label, value }: { label: string; value: string }) { return <Card className="p-3"><div className="text-xs text-zinc-500">{label}</div><div className="text-lg font-bold tabular-nums">{value}</div></Card>; }

export default VoucherDetailedReport;
