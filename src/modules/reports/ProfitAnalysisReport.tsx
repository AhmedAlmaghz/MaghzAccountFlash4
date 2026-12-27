import React, { useState, useEffect, useMemo } from 'react';
import { PieChart, FileDown, Filter, RotateCcw, AlertCircle } from 'lucide-react';
import { Card, Button, Table, PageHeader } from '@/core/ui/components';
import { EmptyState } from '@/core/ui/components/EmptyState';
import { CurrencyBreakdown } from '@/core/ui/components/CurrencyBreakdown';
import { useAppStore } from '@/core/store';
import { getDbAdapter, isElectronPg } from '@/core/database/adapters';
import { exportReportExcel, exportReportPdf, exportReportHtml, useReportBranding, type ReportColumnDef, type ReportSpec } from '@/core/reports';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Legend, PieChart as RePieChart, Pie, Cell } from 'recharts';
import { useTranslation } from '@/core/i18n/useTranslation';
import { useFormatters } from '@/core/utils/useFormatters';
import { useCurrencies } from '@/core/utils/useCurrencyDisplay';
import { buildCurrencyBreakdown, type CurrencyBreakdownResult } from '@/core/utils/currencyBreakdown';
import { YER_CODE } from '@/core/utils/currencyConverter';
import type { Currency } from '@/modules/core/types';
import { usePermission } from '@/modules/auth/hooks/usePermission';
import { useSettings } from '@/core/utils/useSettings';

interface ExpenseBreakdown {
  category: string;
  amount: number;
  percent: number;
  accountId?: string;
}

interface ProductProfit {
  product: string;
  revenue: number;
  cost: number;
  profit: number;
  margin: number;
}

interface PeriodData {
  expenses: ExpenseBreakdown[];
  products: ProductProfit[];
  totalRevenue: number;
  totalDiscount: number;
  totalCogs: number;
  totalExpenses: number;
  totalProfit: number;
  monthlyProfit: Array<{ month: string; profit: number }>;
  revenueBreakdown: CurrencyBreakdownResult;
  discountBreakdown: CurrencyBreakdownResult;
  cogsBreakdown: CurrencyBreakdownResult;
}

const COLORS = ['#3b82f6', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#06b6d4', '#ec4899'];
const MONTHS_AR_KEYS = ['reports.months.jan','reports.months.feb','reports.months.mar','reports.months.apr','reports.months.may','reports.months.jun','reports.months.jul','reports.months.aug','reports.months.sep','reports.months.oct','reports.months.nov','reports.months.dec'];

function defaultFromDate(fiscalYearStart?: string): string {
  if (fiscalYearStart) {
    const fy = new Date(fiscalYearStart);
    if (!isNaN(fy.getTime())) {
      const now = new Date();
      const fyMonth = fy.getMonth();
      const fyDay = fy.getDate();
      // If current month is before fiscal start, use previous year's fiscal start
      const year = now.getMonth() >= fyMonth ? now.getFullYear() : now.getFullYear() - 1;
      return `${year}-${String(fyMonth + 1).padStart(2, '0')}-${String(fyDay).padStart(2, '0')}`;
    }
  }
  const d = new Date();
  return `${d.getFullYear()}-01-01`;
}

function defaultToDate(): string {
  // LOCAL calendar day — `toISOString().split('T')[0]` is UTC (yesterday for GMT+ users).
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** P&L only counts POSTED sales (not drafts/cancelled). */
const POSTED_SALES = "status IN ('posted', 'partially_paid', 'paid') AND deleted_at IS NULL";
/** Net revenue (base currency) excluding output VAT — VAT is not revenue. */
const NET_REVENUE_BASE = 'COALESCE(base_currency_amount, total_amount) - COALESCE(vat_amount * NULLIF(exchange_rate, 0), vat_amount, 0)';
/** Exclude the COGS expense account from operating expenses (COGS added separately). */
const NOT_COGS_ACCOUNT = "AND NOT (a.code = '51101' OR a.id IN (SELECT da.account_id FROM default_accounts da WHERE da.company_id = $1 AND da.function_key = 'default_cogs' AND da.account_id IS NOT NULL))";

function toNumber(v: unknown): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'string') return Number(v);
  return 0;
}

function buildDateRange(from?: string, to?: string, fiscalYearStart?: string): { from: string; to: string } {
  return { from: from || defaultFromDate(fiscalYearStart), to: to || defaultToDate() };
}

export const ProfitAnalysisReport: React.FC = () => {
  const { t } = useTranslation();
  const canView = usePermission('reports.view');
  const canExport = usePermission('reports.export');
  const activeCompany = useAppStore((state) => state.activeCompany);
  const branding = useReportBranding();
  const direction = useAppStore((s) => s.language) === 'en' ? 'ltr' : 'rtl';
  const { formatCurrency } = useFormatters(activeCompany?.id || '');
  const { currencies } = useCurrencies(activeCompany?.id || '');
  const { settings: appSettings } = useSettings(activeCompany?.id || '');
  const fiscalYearStart = appSettings?.fiscalYearStart;
  const [currentPeriod, setCurrentPeriod] = useState<PeriodData | null>(null);
  const [previousPeriod, setPreviousPeriod] = useState<PeriodData | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [compareMode, setCompareMode] = useState(false);
  const [showFilters, setShowFilters] = useState(false);
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');

  useEffect(() => {
    if (!activeCompany?.id) return;
    const companyId = activeCompany.id;
    async function load() {
      setIsLoading(true);
      try {
        const adapter = await getDbAdapter();
      const activeCurrencies: Currency[] = currencies.length > 0 ? currencies : [];

      const computePeriod = async (from?: string, to?: string): Promise<PeriodData> => {
        const range = buildDateRange(from, to, fiscalYearStart);
        const { from: fromD, to: toD } = range;

        // Phase-93: all nine read groups ride ONE typed reports RPC on
        // desktop (reports.getProfitAnalysis, SQL verbatim main-side);
        // the fallback issues the same statements. Mapping below the
        // fetch is shared by both paths.
        // Phase 2 (IAS 21): revenue in BASE currency, cancelled excluded.
        // (Previously: document-currency sums including cancelled invoices.)
        let revRow: Record<string, unknown>;
        let revByCurrencyRows: Record<string, unknown>[];
        let discountRow: Record<string, unknown>;
        let discountByCurrencyRows: Record<string, unknown>[];
        let cogsRow: Record<string, unknown>;
        let cogsByCurrencyRows: Record<string, unknown>[];
        let expenseMovementRows: Record<string, unknown>[];
        let prodsRaw: Record<string, unknown>[];
        let monthlyRows: Record<string, unknown>[];
        if (isElectronPg()) {
          const surface = typeof window !== 'undefined' ? window.electronDB?.reports : undefined;
          if (!surface?.getProfitAnalysis) throw new Error('RPC unavailable');
          const res = await surface.getProfitAnalysis({ from: fromD, to: toD });
          if (!res.success || !res.data) throw new Error(res.error || 'Failed to load profit analysis');
          const d = res.data;
          return computeFromRows({
            revRow: (d.revRow || {}) as Record<string, unknown>,
            revByCurrencyRows: (d.revByCurrencyRows || []) as Record<string, unknown>[],
            discountRow: (d.discountRow || {}) as Record<string, unknown>,
            discountByCurrencyRows: (d.discountByCurrencyRows || []) as Record<string, unknown>[],
            cogsRow: (d.cogsRow || {}) as Record<string, unknown>,
            cogsByCurrencyRows: (d.cogsByCurrencyRows || []) as Record<string, unknown>[],
            expenseMovementRows: (d.expenseMovementRows || []) as Record<string, unknown>[],
            prodsRaw: (d.productRows || []) as Record<string, unknown>[],
            monthlyRows: (d.monthlyRows || []) as Record<string, unknown>[],
          });
        } else {
          // Web fallback runs raw renderer SQL: every joined tenant table
          // is company-scoped above (je/t/a, p/si) or the Electron tenant
          // gate rejects the statement. Fail loudly on any rejection —
          // previously success:false results silently became zero totals.
          const assertOk = (r: { success: boolean; error?: string }) => {
            if (r.success === false) throw new Error(r.error || 'Failed to load profit analysis');
          };
          const revResult = await adapter.query(
            `SELECT COALESCE(SUM(${NET_REVENUE_BASE}), 0) AS revenue,
                    COALESCE(SUM(COALESCE(vat_amount * NULLIF(exchange_rate, 0), vat_amount, 0)), 0) AS vat,
                    COUNT(*) AS invoice_count
               FROM sales_invoices
              WHERE company_id = $1 AND date >= $2 AND date <= $3
                AND ${POSTED_SALES}`,
            [companyId, fromD, toD],
          );
          assertOk(revResult);
          revRow = (revResult.rows?.[0] || {}) as Record<string, unknown>;

          const revByCurrencyResult = await adapter.query(
            `SELECT currency_code, COALESCE(SUM(total_amount - vat_amount), 0) AS amount, COUNT(*) AS inv_count
               FROM sales_invoices
              WHERE company_id = $1 AND date >= $2 AND date <= $3
                AND ${POSTED_SALES}
              GROUP BY currency_code`,
            [companyId, fromD, toD],
          );
          assertOk(revByCurrencyResult);
          revByCurrencyRows = (revByCurrencyResult.rows || []) as Record<string, unknown>[];

          // Discount aggregation — stored in sales_invoices.discount_amount (line + header), posted via JE discount legs
          const discountResult = await adapter.query(
            `SELECT COALESCE(SUM(discount_amount), 0) AS discount
               FROM sales_invoices
              WHERE company_id = $1 AND date >= $2 AND date <= $3
                AND ${POSTED_SALES}`,
            [companyId, fromD, toD],
          );
          assertOk(discountResult);
          discountRow = (discountResult.rows?.[0] || {}) as Record<string, unknown>;
          const discountByCurrencyResult = await adapter.query(
            `SELECT currency_code, COALESCE(SUM(discount_amount), 0) AS amount
               FROM sales_invoices
              WHERE company_id = $1 AND date >= $2 AND date <= $3
                AND ${POSTED_SALES}
              GROUP BY currency_code`,
            [companyId, fromD, toD],
          );
          assertOk(discountByCurrencyResult);
          discountByCurrencyRows = (discountByCurrencyResult.rows || []) as Record<string, unknown>[];

          // Phase 1+2: TRUE COGS = posted sale lines at frozen posting-time
          // cost (base units × unit_cost), in base currency by construction.
          // (Previously: period purchases masquerading as COGS, in mixed
          // currencies. Legacy lines with NULL unit_cost contribute 0.)
          const cogsResult = await adapter.query(
            `SELECT COALESCE(SUM(COALESCE(NULLIF(sil.base_quantity, 0), sil.quantity) * COALESCE(sil.unit_cost, 0)), 0) AS cogs
               FROM sales_invoice_lines sil
               JOIN sales_invoices si ON si.id = sil.invoice_id
              WHERE si.company_id = $1 AND si.date >= $2 AND si.date <= $3
                AND si.status IN ('posted','partially_paid','paid') AND si.deleted_at IS NULL`,
            [companyId, fromD, toD],
          );
          assertOk(cogsResult);
          cogsRow = (cogsResult.rows?.[0] || {}) as Record<string, unknown>;

          const cogsByCurrencyResult = await adapter.query(
            `SELECT si.currency_code, COALESCE(SUM(COALESCE(NULLIF(sil.base_quantity, 0), sil.quantity) * COALESCE(sil.unit_cost, 0)), 0) AS amount
               FROM sales_invoice_lines sil
               JOIN sales_invoices si ON si.id = sil.invoice_id
              WHERE si.company_id = $1 AND si.date >= $2 AND si.date <= $3
                AND si.status IN ('posted','partially_paid','paid') AND si.deleted_at IS NULL
              GROUP BY si.currency_code`,
            [companyId, fromD, toD],
          );
          assertOk(cogsByCurrencyResult);
          cogsByCurrencyRows = (cogsByCurrencyResult.rows || []) as Record<string, unknown>[];

          const expenseMovementsResult = await adapter.query(
            `SELECT je.account_id, COALESCE(SUM(je.debit), 0) AS debits, COALESCE(SUM(je.credit), 0) AS credits
               FROM journal_entries je
               JOIN transactions t ON t.id = je.transaction_id
               JOIN accounts a ON a.id = je.account_id
              WHERE je.company_id = $1 AND t.company_id = $1 AND a.company_id = $1
                AND a.type = 'expense'
                AND t.status = 'posted' AND t.deleted_at IS NULL
                AND t.date >= $2
                AND t.date <= $3
                ${NOT_COGS_ACCOUNT}
              GROUP BY je.account_id`,
            [companyId, fromD, toD],
          );
          assertOk(expenseMovementsResult);
          expenseMovementRows = (expenseMovementsResult.rows || []) as Record<string, unknown>[];

          // Phase 1+2: per-product revenue in base + TRUE posted cost from the
          // frozen line unit_cost (one query, no cross-period purchase proxy).
          const prodResult = await adapter.query(
            `SELECT p.id, p.name_ar,
                    COALESCE(SUM(COALESCE(sil.base_currency_line_total, sil.line_total)), 0) AS revenue,
                    COALESCE(SUM(COALESCE(NULLIF(sil.base_quantity, 0), sil.quantity)), 0) AS qty_sold,
                    COALESCE(SUM(COALESCE(NULLIF(sil.base_quantity, 0), sil.quantity) * COALESCE(sil.unit_cost, 0)), 0) AS cost
               FROM products p
               JOIN sales_invoice_lines sil ON sil.product_id = p.id
               JOIN sales_invoices si ON si.id = sil.invoice_id
              WHERE p.company_id = $1 AND si.company_id = $1
                AND si.date >= $2
                AND si.date <= $3
                AND si.status IN ('posted','partially_paid','paid') AND si.deleted_at IS NULL
              GROUP BY p.id, p.name_ar
              HAVING SUM(COALESCE(sil.base_currency_line_total, sil.line_total)) > 0
              ORDER BY revenue DESC
              LIMIT 10`,
            [companyId, fromD, toD],
          );
          assertOk(prodResult);
          prodsRaw = (prodResult.rows || []) as Record<string, unknown>[];

          const monthlyResult = await adapter.query(
            `WITH months AS (
               SELECT to_char(d, 'YYYY-MM') AS ym
                 FROM generate_series(date_trunc('month', $2::date), date_trunc('month', $3::date), '1 month'::interval) AS d
             ),
             rev AS (
               SELECT to_char(date, 'YYYY-MM') AS ym,
                      COALESCE(SUM(${NET_REVENUE_BASE}), 0) AS revenue
                 FROM sales_invoices
                WHERE company_id = $1 AND date >= $2 AND date <= $3
                  AND status IN ('posted','partially_paid','paid') AND deleted_at IS NULL
                GROUP BY 1
             ),
             cogs AS (
               SELECT to_char(si.date, 'YYYY-MM') AS ym,
                      COALESCE(SUM(COALESCE(NULLIF(sil.base_quantity, 0), sil.quantity) * COALESCE(sil.unit_cost, 0)), 0) AS cogs
                 FROM sales_invoice_lines sil
                 JOIN sales_invoices si ON si.id = sil.invoice_id
                WHERE si.company_id = $1 AND si.date >= $2 AND si.date <= $3
                  AND si.status IN ('posted','partially_paid','paid') AND si.deleted_at IS NULL
                GROUP BY 1
             ),
             exp AS (
               SELECT to_char(t.date, 'YYYY-MM') AS ym,
                      COALESCE(SUM(je.debit - je.credit), 0) AS exp
                 FROM journal_entries je
                 JOIN transactions t ON t.id = je.transaction_id
                 JOIN accounts a ON a.id = je.account_id
                WHERE je.company_id = $1 AND t.company_id = $1 AND a.company_id = $1
                  AND a.type = 'expense'
                  AND t.status = 'posted' AND t.deleted_at IS NULL
                  AND t.date >= $2
                  AND t.date <= $3
                  ${NOT_COGS_ACCOUNT}
                GROUP BY 1
             )
             SELECT months.ym,
                    COALESCE(rev.revenue, 0) AS revenue,
                    COALESCE(cogs.cogs, 0) AS cogs,
                    COALESCE(exp.exp, 0) AS exp
               FROM months
               LEFT JOIN rev ON rev.ym = months.ym
               LEFT JOIN cogs ON cogs.ym = months.ym
               LEFT JOIN exp ON exp.ym = months.ym
              ORDER BY months.ym`,
            [companyId, fromD, toD],
          );
          assertOk(monthlyResult);
          monthlyRows = (monthlyResult.rows || []) as Record<string, unknown>[];
        }
        return computeFromRows({ revRow, revByCurrencyRows, discountRow, discountByCurrencyRows, cogsRow, cogsByCurrencyRows, expenseMovementRows, prodsRaw, monthlyRows });

        // Shared assembly for both fetch paths (hoisted declaration —
        // the desktop branch above returns through this same tail).
        async function computeFromRows(f: {
          revRow: Record<string, unknown>;
          revByCurrencyRows: Record<string, unknown>[];
          discountRow: Record<string, unknown>;
          discountByCurrencyRows: Record<string, unknown>[];
          cogsRow: Record<string, unknown>;
          cogsByCurrencyRows: Record<string, unknown>[];
          expenseMovementRows: Record<string, unknown>[];
          prodsRaw: Record<string, unknown>[];
          monthlyRows: Record<string, unknown>[];
        }): Promise<PeriodData> {
          const { revRow, revByCurrencyRows, discountRow, discountByCurrencyRows, cogsRow, cogsByCurrencyRows, expenseMovementRows, prodsRaw, monthlyRows } = f;
        const totalRevenue = toNumber(revRow.revenue);
        const revBreakdown = buildCurrencyBreakdown(
          revByCurrencyRows.map((r) => ({
            code: String(r.currency_code || YER_CODE),
            amount: toNumber(r.amount),
          })),
          activeCurrencies,
        );
        const totalDiscount = toNumber(discountRow.discount);
        const discountBreakdown = buildCurrencyBreakdown(
          discountByCurrencyRows.map((r) => ({
            code: String(r.currency_code || YER_CODE),
            amount: toNumber(r.amount),
          })),
          activeCurrencies,
        );
        const totalCogs = toNumber(cogsRow.cogs);
        const cogsBreakdown = buildCurrencyBreakdown(
          cogsByCurrencyRows.map((r) => ({
            code: String(r.currency_code || YER_CODE),
            amount: toNumber(r.amount),
          })),
          activeCurrencies,
        );

        const accResult = await adapter.getAccounts(companyId);
        const accounts = (accResult.data || []) as Record<string, unknown>[];
        const cogsAccountIds = new Set<string>(
          accounts
            .filter((a) => String(a.code) === '51101' || (Array.isArray(a.defaultFunctions) ? (a.defaultFunctions as string[]).includes('default_cogs') : false))
            .map((a) => String(a.id || '')),
        );
        // Exclude COGS account: it's added separately as `totalCogs`.
        const expenseAccs = accounts.filter((a) => a.type === 'expense' && !cogsAccountIds.has(String(a.id || '')));
        const movementByAccount = new Map<string, { debits: number; credits: number }>();
        for (const r of expenseMovementRows) {
          movementByAccount.set(String(r.account_id), {
            debits: toNumber(r.debits),
            credits: toNumber(r.credits),
          });
        }
        const expenses: ExpenseBreakdown[] = expenseAccs
          .map((a) => {
            const id = String(a.id || '');
            const mov = movementByAccount.get(id) || { debits: 0, credits: 0 };
            const amount = mov.debits - mov.credits;
            return {
              category: String(a.name_ar || a.name_en || ''),
              amount: Math.max(0, amount),
              percent: 0,
              accountId: id,
            };
          })
          .filter((e) => e.amount > 0)
          .sort((a, b) => b.amount - a.amount);
        const totalExp = expenses.reduce((s, e) => s + e.amount, 0);
        expenses.forEach((e) => {
          e.percent = totalExp > 0 ? Math.round((e.amount / totalExp) * 100) : 0;
        });

        const products: ProductProfit[] = prodsRaw.map((p) => {
          const revenue = toNumber(p.revenue);
          const cost = toNumber(p.cost);
          const profit = revenue - cost;
          return {
            product: String(p.name_ar || ''),
            revenue,
            cost,
            profit,
            margin: revenue > 0 ? Math.round((profit / revenue) * 100) : 0,
          };
        });

        const monthlyProfit = monthlyRows.map((r) => {
          const revenue = toNumber(r.revenue);
          const cogs = toNumber(r.cogs);
          const exp = toNumber(r.exp);
          const ym = String(r.ym ?? '');
          const [year, monthNum] = ym.split('-').map(Number);
          const monthIdx = Math.max(0, Math.min(11, (monthNum || 1) - 1));
          const monthName = t(MONTHS_AR_KEYS[monthIdx]) || String(monthNum || '');
          return {
            month: `${monthName} ${year || ''}`.trim(),
            profit: revenue - cogs - exp,
          };
        });

        const totalExpenses = totalCogs + totalExp;

        return {
          expenses,
          products,
          totalRevenue,
          totalDiscount,
          totalCogs,
          totalExpenses,
          totalProfit: totalRevenue - totalExpenses,
          monthlyProfit,
          revenueBreakdown: revBreakdown,
          discountBreakdown,
          cogsBreakdown,
        };
        }
      };

      const current = await computePeriod(fromDate || undefined, toDate || undefined);
      setCurrentPeriod(current);

      if (compareMode) {
        const range = buildDateRange(fromDate || undefined, toDate || undefined);
        const fromMs = new Date(range.from).getTime();
        const toMs = new Date(range.to).getTime();
        const duration = Math.max(toMs - fromMs, 24 * 60 * 60 * 1000);
        const prevTo = new Date(fromMs - 24 * 60 * 60 * 1000);
        const prevFrom = new Date(prevTo.getTime() - duration);
        const prev = await computePeriod(prevFrom.toISOString().split('T')[0], prevTo.toISOString().split('T')[0]);
        setPreviousPeriod(prev);
      } else {
        setPreviousPeriod(null);
      }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to load report');
        setCurrentPeriod(null);
        setPreviousPeriod(null);
      } finally {
        setIsLoading(false);
      }
    }
    load();
  }, [activeCompany?.id, fromDate, toDate, compareMode, currencies, t, fiscalYearStart]);

  const comparisonChart = useMemo(() => {
    if (!currentPeriod) return [];
    if (!previousPeriod) {
      return currentPeriod.monthlyProfit.map((m) => ({ name: m.month, current: m.profit, previous: 0 }));
    }
    return currentPeriod.monthlyProfit.map((m, i) => ({
      name: m.month,
      current: m.profit,
      previous: previousPeriod.monthlyProfit[i]?.profit || 0,
    }));
  }, [currentPeriod, previousPeriod]);

  const buildSpec = (): ReportSpec => {
    const expenses = currentPeriod?.expenses ?? [];
    const columns: ReportColumnDef[] = [
      { key: 'category', header: t('reports.category') },
      { key: 'amount', header: t('reports.amount'), format: 'money' },
      { key: 'percent', header: t('reports.percentage'), format: 'percent' },
    ];
    const periodLabel = fromDate || toDate
      ? `${t('reports.fromDate')}: ${fromDate || '…'} — ${t('reports.toDate')}: ${toDate || '…'}`
      : undefined;
    return {
      columns,
      rows: expenses as unknown as Record<string, unknown>[],
      meta: {
        title: t('reports.profitAnalysis.title'),
        subtitle: branding.companyName,
        ...(periodLabel ? { periodLabel } : {}),
        direction,
      },
      branding,
      filename: 'Profit_Analysis',
      totals: {
        label: t('reports.total'),
        values: { amount: expenses.reduce((s, e) => s + e.amount, 0) },
      },
    };
  };

  const handleExportExcel = async () => {
    if (!currentPeriod) return;
    await exportReportExcel(buildSpec());
  };

  const handleExportPDF = async () => {
    if (!currentPeriod) return;
    await exportReportPdf(buildSpec());
  };

  const handleExportHtml = () => {
    if (!currentPeriod) return;
    return exportReportHtml(buildSpec());
  };

  if (!canView) {
    return (
      <div className="flex items-center justify-center h-96">
        <div className="text-center">
          <PieChart size={48} className="mx-auto mb-4 text-slate-400" />
          <p className="text-lg font-medium text-slate-700 dark:text-slate-200">{t('reports.noPermission')}</p>
        </div>
      </div>
    );
  }

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-96">
        <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-primary-600" />
      </div>
    );
  }

  if (error) {
    // A failed query must NOT look like "no data" — that sends the user
    // hunting for missing documents instead of reading the real reason.
    return (
      <div className="flex items-center justify-center h-96">
        <div className="text-center max-w-lg">
          <AlertCircle size={48} className="mx-auto mb-4 text-danger-500" />
          <p className="text-lg font-medium text-slate-700 dark:text-slate-200">{t('reports.loadError')}</p>
          <p className="mt-2 text-sm text-slate-500 dark:text-slate-400 break-words" dir="ltr">{error}</p>
        </div>
      </div>
    );
  }

  if (!currentPeriod) {
    return (
      <EmptyState
        icon="inbox"
        title={t('reports.noData')}
        description={t('reports.profitAnalysis.noDataDesc')}
      />
    );
  }

  return (
    <div className="space-y-6 animate-fade-in">
      <PageHeader
        icon={<PieChart size={22} />}
        title={t('reports.profitAnalysis.title')}
        subtitle={t('reports.profitAnalysis.subtitle')}
        actions={
          <>
            <Button variant="secondary" leftIcon={<Filter size={16} />} onClick={() => setShowFilters((s) => !s)}>
              {t('reports.filter')}
            </Button>
            <Button variant="secondary" leftIcon={<FileDown size={16} />} onClick={handleExportExcel} disabled={!canExport}>
              {t('reports.exportExcel')}
            </Button>
            <Button variant="secondary" leftIcon={<FileDown size={16} />} onClick={handleExportPDF} disabled={!canExport}>
              {t('reports.exportPdf')}
            </Button>
            <Button variant="secondary" leftIcon={<FileDown size={16} />} onClick={handleExportHtml} disabled={!canExport}>
              {t('reports.exportHtml')}
            </Button>
          </>
        }
      />

      {showFilters && (
        <Card>
          <div className="p-4 grid grid-cols-1 md:grid-cols-4 gap-4">
            <div>
              <label className="block text-xs text-slate-500 mb-1">{t('reports.fromDate')}</label>
              <input type="date" className="w-full min-h-11 px-3 py-2 text-sm border rounded-xl dark:bg-slate-900 dark:border-slate-600" value={fromDate} onChange={(e) => setFromDate(e.target.value)} />
            </div>
            <div>
              <label className="block text-xs text-slate-500 mb-1">{t('reports.toDate')}</label>
              <input type="date" className="w-full min-h-11 px-3 py-2 text-sm border rounded-xl dark:bg-slate-900 dark:border-slate-600" value={toDate} onChange={(e) => setToDate(e.target.value)} />
            </div>
            <div className="flex items-end">
              <label className="flex items-center gap-2 text-sm text-slate-600 dark:text-slate-300 cursor-pointer select-none">
                <input type="checkbox" className="w-4 h-4 rounded border-slate-300 text-primary-600 focus:ring-primary-500" checked={compareMode} onChange={(e) => setCompareMode(e.target.checked)} />
                {t('reports.comparePrevious')}
              </label>
            </div>
            <div className="flex items-end">
              <Button variant="ghost" size="sm" leftIcon={<RotateCcw size={14} />} onClick={() => { setFromDate(''); setToDate(''); }}>
                {t('reports.clearFilter')}
              </Button>
            </div>
          </div>
        </Card>
      )}

      {/* KPIs */}
      <div className="grid grid-cols-1 md:grid-cols-5 gap-4">
        <Card>
          <div className="p-4 text-center">
            <p className="text-sm text-slate-500 dark:text-slate-400">{t('reports.totalRevenue')}</p>
            <p className="text-2xl font-bold text-emerald-600 dark:text-emerald-400">{formatCurrency(currentPeriod.totalRevenue)}</p>
            {compareMode && previousPeriod && (
              <p className="text-xs text-slate-400 mt-1">{t('reports.previousPeriod')}: {formatCurrency(previousPeriod.totalRevenue)}</p>
            )}
          </div>
        </Card>
        <Card>
          <div className="p-4 text-center">
            <p className="text-sm text-slate-500 dark:text-slate-400">{t('sales.discount')}</p>
            <p className="text-2xl font-bold text-amber-600 dark:text-amber-400">{formatCurrency(currentPeriod.totalDiscount)}</p>
            {compareMode && previousPeriod && (
              <p className="text-xs text-slate-400 mt-1">{t('reports.previousPeriod')}: {formatCurrency(previousPeriod.totalDiscount)}</p>
            )}
          </div>
        </Card>
        <Card>
          <div className="p-4 text-center">
            <p className="text-sm text-slate-500 dark:text-slate-400">{t('reports.costOfGoodsSold')}</p>
            <p className="text-2xl font-bold text-amber-600 dark:text-amber-400">{formatCurrency(currentPeriod.totalCogs)}</p>
            {compareMode && previousPeriod && (
              <p className="text-xs text-slate-400 mt-1">{t('reports.previousPeriod')}: {formatCurrency(previousPeriod.totalCogs)}</p>
            )}
          </div>
        </Card>
        <Card>
          <div className="p-4 text-center">
            <p className="text-sm text-slate-500 dark:text-slate-400">{t('reports.totalExpenses')}</p>
            <p className="text-2xl font-bold text-rose-600 dark:text-rose-400">{formatCurrency(currentPeriod.totalExpenses)}</p>
            {compareMode && previousPeriod && (
              <p className="text-xs text-slate-400 mt-1">{t('reports.previousPeriod')}: {formatCurrency(previousPeriod.totalExpenses)}</p>
            )}
          </div>
        </Card>
        <Card>
          <div className="p-4 text-center">
            <p className="text-sm text-slate-500 dark:text-slate-400">{t('reports.netProfit')}</p>
            <p className={`text-2xl font-bold ${currentPeriod.totalProfit >= 0 ? 'text-blue-600 dark:text-blue-400' : 'text-rose-600 dark:text-rose-400'}`}>
              {formatCurrency(currentPeriod.totalProfit)}
            </p>
            {compareMode && previousPeriod && (
              <p className="text-xs text-slate-400 mt-1">{t('reports.previousPeriod')}: {formatCurrency(previousPeriod.totalProfit)}</p>
            )}
          </div>
        </Card>
      </div>

      {/* Comparison Chart */}
      {compareMode && (
        <Card>
          <div className="p-4">
            <h3 className="font-semibold text-slate-900 dark:text-slate-50 mb-4">{t('reports.periodComparison')}</h3>
            <div style={{ height: 300 }}>
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={comparisonChart}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                  <XAxis dataKey="name" tick={{ fontSize: 12 }} />
                  <YAxis tickFormatter={(v) => `${(v / 1000).toFixed(0)}K`} />
                  <Tooltip formatter={(value: unknown) => formatCurrency(Number(value))} />
                  <Legend />
                  <Bar dataKey="current" fill="#3b82f6" name={t('reports.currentPeriod')} radius={[4, 4, 0, 0]} />
                  <Bar dataKey="previous" fill="#94a3b8" name={t('reports.previousPeriod')} radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>
        </Card>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <Card>
          <div className="p-4">
            <h3 className="font-semibold text-slate-900 dark:text-slate-50 mb-4">{t('reports.expenseDistribution')}</h3>
            <div style={{ height: 300 }}>
              <ResponsiveContainer width="100%" height="100%">
                <RePieChart>
                  <Pie data={currentPeriod.expenses} cx="50%" cy="50%" innerRadius={60} outerRadius={100} paddingAngle={4} dataKey="amount" nameKey="category">
                    {currentPeriod.expenses.map((_, index) => (
                      <Cell key={`cell-${index}`} fill={COLORS[index % COLORS.length]} />
                    ))}
                  </Pie>
                  <Tooltip formatter={(value: unknown) => formatCurrency(Number(value))} />
                </RePieChart>
              </ResponsiveContainer>
            </div>
            <div className="flex flex-wrap gap-3 justify-center mt-2">
              {currentPeriod.expenses.map((e, i) => (
                <div key={e.category} className="flex items-center gap-1.5 text-xs">
                  <div className="w-3 h-3 rounded-full" style={{ backgroundColor: COLORS[i % COLORS.length] }} />
                  <span className="text-slate-600 dark:text-slate-300">{e.category} ({e.percent}%)</span>
                </div>
              ))}
            </div>
          </div>
        </Card>

        <Card>
          <div className="p-4">
            <h3 className="font-semibold text-slate-900 dark:text-slate-50 mb-4">{t('reports.expenseDetails')}</h3>
            <Table
              data={currentPeriod.expenses}
              columns={[
                { key: 'category', header: t('reports.expenseItem'), mobile: 'title' as const },
                { key: 'amount', header: t('reports.amount'), align: 'right', mobile: 'subtitle' as const, render: (row) => formatCurrency(row.amount) },
                { key: 'percent', header: t('reports.percentage'), align: 'right', render: (row) => `${row.percent}%` },
              ]}
              keyExtractor={(row) => row.category}
            />
          </div>
        </Card>
      </div>

      <Card>
        <div className="p-4">
          <h3 className="font-semibold text-slate-900 dark:text-slate-50 mb-4">{t('reports.topSellingProducts')}</h3>
          <Table
            data={currentPeriod.products}
            columns={[
              { key: 'product', header: t('reports.product'), mobile: 'title' as const },
              { key: 'revenue', header: t('reports.revenue'), align: 'right', mobile: 'subtitle' as const, render: (row) => formatCurrency(row.revenue) },
              { key: 'cost', header: t('reports.cost'), align: 'right', mobile: 'hidden' as const, render: (row) => formatCurrency(row.cost) },
              { key: 'profit', header: t('reports.profit'), align: 'right', render: (row) => formatCurrency(row.profit) },
              { key: 'margin', header: t('reports.margin'), align: 'right', render: (row) => (
                <span className={`font-medium ${row.margin >= 30 ? 'text-emerald-600' : row.margin >= 15 ? 'text-amber-600' : 'text-rose-600'}`}>
                  {row.margin}%
                </span>
              )},
            ]}
            keyExtractor={(row) => row.product}
          />
        </div>
      </Card>

      {/* Currency Breakdown */}
      {(currentPeriod.revenueBreakdown.items.length > 0 || currentPeriod.cogsBreakdown.items.length > 0 || currentPeriod.discountBreakdown.items.length > 0) && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <CurrencyBreakdown result={currentPeriod.revenueBreakdown} title={t('reports.revenueByCurrency')} />
          <CurrencyBreakdown result={currentPeriod.discountBreakdown} title={t('sales.discount')} />
          <CurrencyBreakdown result={currentPeriod.cogsBreakdown} title={t('reports.costOfGoodsSoldByCurrency')} />
        </div>
      )}
    </div>
  );
};

export default ProfitAnalysisReport;
