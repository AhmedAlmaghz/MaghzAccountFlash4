import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { FileSpreadsheet, FileDown, RotateCcw, Filter, Receipt } from 'lucide-react';
import { Card, Button, PageHeader, DynamicTable } from '@/core/ui/components';
import { EmptyState } from '@/core/ui/components/EmptyState';
import { useAppStore } from '@/core/store';
import { getDbAdapter } from '@/core/database/adapters';
import {
  exportReportExcel,
  exportReportPdf,
  useReportBranding,
  type ReportColumnDef,
  type ReportSpec,
} from '@/core/reports';
import { useTranslation } from '@/core/i18n/useTranslation';
import { useFormatters } from '@/core/utils/useFormatters';
import { usePermission } from '@/modules/auth/hooks/usePermission';

/**
 * Detailed sales report — one row per sales invoice with everything needed
 * for accounting/audit, plus header-level totals. Built correctly against the
 * real schema (no per-line discount/VAT columns — those were dropped in
 * 0007_remove_line_discount_vat; discount + VAT live at invoice level).
 */
interface SalesDetailRow {
  id: string;
  invoiceNumber: string;
  date: string;
  dueDate: string | null;
  customerName: string;
  customerTaxNumber: string | null;
  status: string;
  paymentType: string;
  currencyCode: string;
  subtotal: number;
  discountAmount: number;
  vatAmount: number;
  totalAmount: number;
  paidAmount: number;
  outstanding: number;
  baseCurrencyAmount: number;
  lineCount: number;
  reference: string | null;
  notes: string | null;
}

const PAYMENT_KEYS: Record<string, string> = {
  cash: 'sales.payment.cash',
  credit: 'sales.payment.credit',
};

const STATUS_KEYS: Record<string, string> = {
  draft: 'sales.status.draft',
  posted: 'sales.status.posted',
  paid: 'sales.status.paid',
  partially_paid: 'sales.status.partiallyPaid',
  cancelled: 'sales.status.cancelled',
};

export const SalesDetailedReport: React.FC = () => {
  const { t } = useTranslation();
  const canView = usePermission('reports.view');
  const canExport = usePermission('reports.export');
  const activeCompany = useAppStore((s) => s.activeCompany);
  const branding = useReportBranding();
  const direction = useAppStore((s) => s.language) === 'en' ? 'ltr' : 'rtl';
  const { formatCurrency } = useFormatters(activeCompany?.id || '');

  const [rows, setRows] = useState<SalesDetailRow[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [customerFilter, setCustomerFilter] = useState('');
  const [showFilters, setShowFilters] = useState(false);

  const load = useCallback(async () => {
    if (!activeCompany?.id) return;
    setIsLoading(true);
    try {
      const adapter = await getDbAdapter();
      const result = await adapter.query(
        `SELECT i.id,
                i.invoice_number,
                i.date,
                i.due_date,
                i.status,
                i.payment_type,
                i.currency_code,
                i.subtotal,
                i.discount_amount,
                i.vat_amount,
                i.total_amount,
                i.paid_amount,
                COALESCE(i.base_currency_amount, i.total_amount) AS base_currency_amount,
                i.reference,
                i.notes,
                COALESCE(c.name, '') AS customer_name,
                c.tax_number AS customer_tax_number,
                (SELECT COUNT(*)::int FROM sales_invoice_lines l WHERE l.invoice_id = i.id) AS line_count
           FROM sales_invoices i
           LEFT JOIN customers c ON c.id = i.customer_id AND c.company_id = $1::uuid
          WHERE i.company_id = $1::uuid
            AND i.status != 'cancelled' AND i.deleted_at IS NULL
            AND ($2::date IS NULL OR i.date >= $2::date)
            AND ($3::date IS NULL OR i.date <= $3::date)
          ORDER BY i.date DESC, i.invoice_number DESC`,
        [activeCompany.id, fromDate || null, toDate || null]
      );
      const dbRows = (result.rows || []) as Record<string, unknown>[];
      const mapped: SalesDetailRow[] = dbRows.map((r) => {
        const totalAmount = Number(r.total_amount) || 0;
        const paidAmount = Number(r.paid_amount) || 0;
        return {
          id: String(r.id),
          invoiceNumber: String(r.invoice_number ?? ''),
          date: r.date ? String(r.date).slice(0, 10) : '',
          dueDate: r.due_date ? String(r.due_date).slice(0, 10) : null,
          customerName: String(r.customer_name ?? ''),
          customerTaxNumber: r.customer_tax_number ? String(r.customer_tax_number) : null,
          status: String(r.status ?? ''),
          paymentType: String(r.payment_type ?? 'credit'),
          currencyCode: String(r.currency_code ?? 'YER'),
          subtotal: Number(r.subtotal) || 0,
          discountAmount: Number(r.discount_amount) || 0,
          vatAmount: Number(r.vat_amount) || 0,
          totalAmount,
          paidAmount,
          outstanding: Math.max(0, totalAmount - paidAmount),
          baseCurrencyAmount: Number(r.base_currency_amount) || totalAmount,
          lineCount: Number(r.line_count) || 0,
          reference: r.reference ? String(r.reference) : null,
          notes: r.notes ? String(r.notes) : null,
        };
      });
      setRows(mapped);
    } catch {
      setRows([]);
    } finally {
      setIsLoading(false);
    }
  }, [activeCompany?.id, fromDate, toDate]);

  useEffect(() => { void load(); }, [load]);

  const filtered = useMemo(() => {
    const q = customerFilter.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((r) => r.customerName.toLowerCase().includes(q) || r.invoiceNumber.toLowerCase().includes(q));
  }, [rows, customerFilter]);

  const totals = useMemo(() => {
    return filtered.reduce(
      (acc, r) => {
        acc.subtotal += r.subtotal;
        acc.discountAmount += r.discountAmount;
        acc.vatAmount += r.vatAmount;
        acc.totalAmount += r.totalAmount;
        acc.paidAmount += r.paidAmount;
        acc.outstanding += r.outstanding;
        acc.baseCurrencyAmount += r.baseCurrencyAmount;
        acc.count += 1;
        return acc;
      },
      { subtotal: 0, discountAmount: 0, vatAmount: 0, totalAmount: 0, paidAmount: 0, outstanding: 0, baseCurrencyAmount: 0, count: 0 }
    );
  }, [filtered]);

  const resetFilters = () => { setFromDate(''); setToDate(''); setCustomerFilter(''); };

  const statusLabel = useCallback((s: string) => t(STATUS_KEYS[s] || 'sales.status.draft', { default: s }), [t]);
  const paymentLabel = useCallback((p: string) => t(PAYMENT_KEYS[p] || 'sales.payment.credit', { default: p }), [t]);

  const reportColumns = useMemo<ReportColumnDef[]>(() => [
    { key: 'invoiceNumber', header: t('sales.invoice.number', { default: 'رقم الفاتورة' }) },
    { key: 'date', header: t('common.date', { default: 'التاريخ' }) },
    { key: 'dueDate', header: t('common.dueDate', { default: 'الاستحقاق' }) },
    { key: 'customerName', header: t('sales.customer.title', { default: 'العميل' }) },
    { key: 'customerTaxNumber', header: t('common.taxNumber', { default: 'الرقم الضريبي' }) },
    { key: 'status', header: t('common.status', { default: 'الحالة' }) },
    { key: 'paymentType', header: t('common.paymentType', { default: 'نوع الدفع' }) },
    { key: 'currencyCode', header: t('common.currency', { default: 'العملة' }) },
    { key: 'subtotal', header: t('common.subtotal', { default: 'المجموع الفرعي' }), format: 'money', align: 'end' },
    { key: 'discountAmount', header: t('common.discount', { default: 'الخصم' }), format: 'money', align: 'end' },
    { key: 'vatAmount', header: t('common.vat', { default: 'الضريبة' }), format: 'money', align: 'end' },
    { key: 'totalAmount', header: t('common.total', { default: 'الإجمالي' }), format: 'money', align: 'end' },
    { key: 'paidAmount', header: t('common.paid', { default: 'المدفوع' }), format: 'money', align: 'end' },
    { key: 'outstanding', header: t('reports.outstanding', { default: 'المستحق' }), format: 'money', align: 'end' },
    { key: 'lineCount', header: t('reports.items', { default: 'عدد الأصناف' }), format: 'number', align: 'end' },
    { key: 'reference', header: t('common.reference', { default: 'المرجع' }) },
  ], [t]);

  const buildSpec = useCallback((): ReportSpec => ({
    branding,
    columns: reportColumns,
    rows: filtered.map((r) => ({ ...r, status: statusLabel(r.status), paymentType: paymentLabel(r.paymentType), reference: r.reference ?? '' })),
    totals: {
      label: t('common.total', { default: 'الإجمالي' }),
      values: {
        totalAmount: totals.totalAmount,
        paidAmount: totals.paidAmount,
        outstanding: totals.outstanding,
        vatAmount: totals.vatAmount,
        discountAmount: totals.discountAmount,
      },
    },
    meta: {
      title: t('reports.salesDetailed.title', { default: 'تقرير المبيعات المفصّل' }),
      subtitle: activeCompany?.name,
      direction,
      periodLabel: `${t('reports.fromDate', { default: 'من' })}: ${fromDate || '—'} — ${t('reports.toDate', { default: 'إلى' })}: ${toDate || '—'}`,
    },
    filename: `sales_detailed_${new Date().toISOString().slice(0, 10)}`,
  }), [t, activeCompany?.name, branding, direction, reportColumns, filtered, totals, fromDate, toDate, statusLabel, paymentLabel]);

  const tableColumns = useMemo(() => [
    { key: 'invoiceNumber', header: t('sales.invoice.number', { default: 'رقم الفاتورة' }), mobile: 'title' as const },
    { key: 'date', header: t('common.date', { default: 'التاريخ' }) },
    { key: 'customerName', header: t('sales.customer.title', { default: 'العميل' }) },
    { key: 'status', header: t('common.status', { default: 'الحالة' }), render: (r: SalesDetailRow) => statusLabel(r.status) },
    { key: 'paymentType', header: t('common.paymentType', { default: 'نوع الدفع' }), render: (r: SalesDetailRow) => paymentLabel(r.paymentType) },
    { key: 'subtotal', header: t('common.subtotal', { default: 'المجموع الفرعي' }), align: 'right' as const, render: (r: SalesDetailRow) => formatCurrency(r.subtotal) },
    { key: 'discountAmount', header: t('common.discount', { default: 'الخصم' }), align: 'right' as const, render: (r: SalesDetailRow) => formatCurrency(r.discountAmount) },
    { key: 'vatAmount', header: t('common.vat', { default: 'الضريبة' }), align: 'right' as const, render: (r: SalesDetailRow) => formatCurrency(r.vatAmount) },
    { key: 'totalAmount', header: t('common.total', { default: 'الإجمالي' }), align: 'right' as const, render: (r: SalesDetailRow) => formatCurrency(r.totalAmount) },
    { key: 'paidAmount', header: t('common.paid', { default: 'المدفوع' }), align: 'right' as const, render: (r: SalesDetailRow) => formatCurrency(r.paidAmount) },
    { key: 'outstanding', header: t('reports.outstanding', { default: 'المستحق' }), align: 'right' as const, render: (r: SalesDetailRow) => formatCurrency(r.outstanding) },
    { key: 'reference', header: t('common.reference', { default: 'المرجع' }), render: (r: SalesDetailRow) => r.reference ?? '—' },
  ], [t, formatCurrency]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!canView) {
    return <EmptyState title={t('reports.noPermission', { default: 'لا تملك صلاحية عرض التقارير' })} />;
  }

  return (
    <div className="space-y-6" dir={direction}>
      <PageHeader
        title={t('reports.salesDetailed.title', { default: 'تقرير المبيعات المفصّل' })}
        subtitle={t('reports.salesDetailed.desc', { default: 'تفاصيل كل فاتورة مبيعات مع الإجماليات والضريبة والدفع والمرجع' })}
        actions={canExport ? (
          <div className="flex gap-2">
            <Button size="sm" variant="outline" leftIcon={<FileSpreadsheet size={16} />} onClick={() => exportReportExcel(buildSpec())}>
              {t('common.excel', { default: 'Excel' })}
            </Button>
            <Button size="sm" variant="outline" leftIcon={<FileDown size={16} />} onClick={() => exportReportPdf(buildSpec())}>
              {t('common.pdf', { default: 'PDF' })}
            </Button>
          </div>
        ) : null}
      />

      {/* KPI cards */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Kpi label={t('reports.totalInvoices', { default: 'عدد الفواتير' })} value={String(totals.count)} />
        <Kpi label={t('common.total', { default: 'الإجمالي' })} value={formatCurrency(totals.totalAmount)} />
        <Kpi label={t('common.vat', { default: 'الضريبة' })} value={formatCurrency(totals.vatAmount)} />
        <Kpi label={t('reports.outstanding', { default: 'المستحق' })} value={formatCurrency(totals.outstanding)} />
      </div>

      {/* Filters */}
      <Card className="p-4">
        <div className="flex items-center justify-between mb-3">
          <button type="button" className="inline-flex items-center gap-2 text-sm font-semibold" onClick={() => setShowFilters((v) => !v)}>
            <Filter size={16} /> {t('common.filter', { default: 'فلترة' })}
          </button>
          <Button size="sm" variant="ghost" leftIcon={<RotateCcw size={14} />} onClick={resetFilters}>{t('table.reset', { default: 'إعادة ضبط' })}</Button>
        </div>
        {showFilters && (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <label className="text-sm">
              <span className="block text-xs font-semibold text-zinc-500 mb-1">{t('reports.fromDate', { default: 'من' })}</span>
              <input type="date" value={fromDate} onChange={(e) => setFromDate(e.target.value)} className="form-control w-full" />
            </label>
            <label className="text-sm">
              <span className="block text-xs font-semibold text-zinc-500 mb-1">{t('reports.toDate', { default: 'إلى' })}</span>
              <input type="date" value={toDate} onChange={(e) => setToDate(e.target.value)} className="form-control w-full" />
            </label>
            <label className="text-sm">
              <span className="block text-xs font-semibold text-zinc-500 mb-1">{t('sales.customer.title', { default: 'العميل' })}</span>
              <input value={customerFilter} onChange={(e) => setCustomerFilter(e.target.value)} placeholder={t('common.search', { default: 'بحث' })} className="form-control w-full" />
            </label>
          </div>
        )}
      </Card>

      {/* Table */}
      <Card className="p-0">
        {isLoading ? (
          <div className="p-6 text-sm text-zinc-500">{t('common.loading', { default: 'جارٍ التحميل…' })}</div>
        ) : filtered.length === 0 ? (
          <EmptyState icon="inbox" title={t('common.noData', { default: 'لا توجد بيانات' })} />
        ) : (
          <DynamicTable
            tableKey="reports.salesDetailed"
            data={filtered}
            columns={tableColumns}
            keyExtractor={(r) => r.id}
          />
        )}
      </Card>

      {/* Totals summary */}
      {filtered.length > 0 && (
        <Card className="p-4">
          <div className="flex items-center gap-2 mb-3 font-semibold"><Receipt size={16} />{t('common.total', { default: 'الإجمالي' })}</div>
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3 text-sm">
            <Total label={t('common.subtotal', { default: 'المجموع الفرعي' })} value={formatCurrency(totals.subtotal)} />
            <Total label={t('common.discount', { default: 'الخصم' })} value={formatCurrency(totals.discountAmount)} />
            <Total label={t('common.vat', { default: 'الضريبة' })} value={formatCurrency(totals.vatAmount)} />
            <Total label={t('common.total', { default: 'الإجمالي' })} value={formatCurrency(totals.totalAmount)} />
            <Total label={t('common.paid', { default: 'المدفوع' })} value={formatCurrency(totals.paidAmount)} />
            <Total label={t('reports.outstanding', { default: 'المستحق' })} value={formatCurrency(totals.outstanding)} />
          </div>
        </Card>
      )}
    </div>
  );
};

function Kpi({ label, value }: { label: string; value: string }) {
  return (
    <Card className="p-3">
      <div className="text-xs text-zinc-500">{label}</div>
      <div className="text-lg font-bold tabular-nums">{value}</div>
    </Card>
  );
}

function Total({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-xs text-zinc-500">{label}</div>
      <div className="font-semibold tabular-nums">{value}</div>
    </div>
  );
}

export default SalesDetailedReport;
