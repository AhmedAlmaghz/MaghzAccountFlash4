import { useState, useEffect } from 'react';
import { getDbAdapter, isElectronPg } from '@/core/database/adapters';
import { cachedPromise, invalidateQueryCache } from '@/core/utils/queryCache';
import { localDateString, parseLocalDate } from '@/core/utils/date';
import type { DbAdapter } from '@/core/database/adapters/types';
import { aggregateCustomerAging, parseOutstandingRows, type CustomerAging } from '@/core/utils/aging';
import { crmApi } from '@/modules/crm/api';

export type PeriodFilter = 'today' | 'week' | 'month' | 'year' | 'custom';

export interface DateRange {
  from?: string;
  to?: string;
}

export interface DashboardData {
  totalRevenue: number;
  totalExpenses: number;
  netProfit: number;
  invoicesCount: number;
  productsCount: number;
  customersCount: number;
  suppliersCount: number;
  employeesCount: number;
  receiptVouchersCount: number;
  receiptVouchersTotal: number;
  receiptVouchersDrafts: number;
  paymentVouchersCount: number;
  paymentVouchersTotal: number;
  paymentVouchersDrafts: number;
  lowStockCount: number;
  overdueInvoicesCount: number;
  crmLeadsCount: number;
  crmOpportunitiesCount: number;
  crmPipelineValue: number;
  crmConversionRate: number;
  crmWonDealsCount: number;
  crmLostDealsCount: number;
  crmAvgDealValue: number;
  pipelineByStage: Array<{ stage: string; value: number; count: number }>;
  monthlyRevenue: Array<{ month: string; revenue: number; expenses: number }>;
  topProducts: Array<{ name: string; value: number }>;
  arAging: Array<{ range: string; amount: number }>;
  cashFlow: Array<{ month: string; inflow: number; outflow: number }>;
  salesTrend: Array<{ date: string; sales: number; purchases: number }>;
  profitTrend: Array<{ date: string; profit: number }>;
  categoryShare: Array<{ name: string; value: number }>;
}

export interface DashboardFilters {
  period: PeriodFilter;
  dateRange?: DateRange;
  comparePrevious: boolean;
}

function getPeriodDates(period: PeriodFilter, customRange?: DateRange): { from: Date; to: Date } {
  const to = new Date();
  const from = new Date();

  switch (period) {
    case 'today':
      from.setHours(0, 0, 0, 0);
      break;
    case 'week':
      from.setDate(to.getDate() - 6);
      from.setHours(0, 0, 0, 0);
      break;
    case 'month':
      from.setDate(1);
      from.setHours(0, 0, 0, 0);
      break;
    case 'year':
      from.setMonth(0, 1);
      from.setHours(0, 0, 0, 0);
      break;
    case 'custom':
      if (customRange?.from && customRange?.to) {
        const parsedFrom = parseLocalDate(customRange.from);
        const parsedTo = parseLocalDate(customRange.to);
        return {
          from: isNaN(parsedFrom.getTime()) ? new Date(customRange.from) : parsedFrom,
          to: isNaN(parsedTo.getTime()) ? new Date(customRange.to) : parsedTo,
        };
      }
      from.setMonth(to.getMonth() - 1);
      break;
  }

  return { from, to };
}

function getPreviousPeriodDates(period: PeriodFilter, customRange?: DateRange): { from: Date; to: Date } {
  const current = getPeriodDates(period, customRange);
  const duration = current.to.getTime() - current.from.getTime();
  const from = new Date(current.from.getTime() - duration);
  const to = new Date(current.to.getTime() - duration);
  return { from, to };
}

function formatDate(d: Date): string {
  return localDateString(d);
}

function toNum(v: unknown): number {
  if (v == null) return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

export interface ComparisonData {
  current: DashboardData;
  previous?: DashboardData;
}

export function useDashboard(companyId: string, filters: DashboardFilters) {
  const [data, setData] = useState<ComparisonData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);

  useEffect(() => {
    if (!companyId) return;
    let cancelled = false;

    async function load() {
      setIsLoading(true);
      setError(null);
      try {
        const adapter = await getDbAdapter();
        const currentRange = getPeriodDates(filters.period, filters.dateRange);
        const prevRange = filters.comparePrevious ? getPreviousPeriodDates(filters.period, filters.dateRange) : null;

        const currentData = await cachedPromise(
          `dashboard:${companyId}:current:${rangeKey(currentRange)}`,
          DASHBOARD_TTL_MS,
          () => fetchDashboardData(adapter, companyId, currentRange),
        );
        let previousData: DashboardData | undefined;

        if (prevRange) {
          previousData = await cachedPromise(
            `dashboard:${companyId}:previous:${rangeKey(prevRange)}`,
            DASHBOARD_TTL_MS,
            () => fetchDashboardData(adapter, companyId, prevRange),
          );
        }

        if (!cancelled) {
          setData({ current: currentData, previous: previousData });
        }
      } catch (err) {
        // Surface the failure (previously swallowed: stale/zero widgets with
        // no signal). Previous data is retained alongside the error banner.
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      }
      if (!cancelled) {
        setIsLoading(false);
      }
    }

    load();

    return () => {
      cancelled = true;
    };
  }, [companyId, filters]);

  return { data, isLoading, error };
}

/** How long a dashboard read stays fresh. */
const DASHBOARD_TTL_MS = 15_000;

/** A stable key for a date range (the dashboard cache is keyed by it). */
function rangeKey(range: { from: Date; to: Date }): string {
  return `${formatDate(range.from)}..${formatDate(range.to)}`;
}

/** Force the dashboard to re-read (the refresh button calls this). */
export function invalidateDashboardCache(companyId?: string): void {
  invalidateQueryCache(companyId ? `dashboard:${companyId}` : 'dashboard:');
}

// Phase 2 (IAS 21): aging aggregates in BASE currency — document-currency
// sums across USD/YER/SAR invoices are meaningless. Table aliases below are
// load-bearing: the Electron raw-SQL tenant gate scopes per alias in
// multi-table statements (unaliased company_id only counts single-table).
// COALESCE keeps legacy
// rows (base columns backfilled as 0/NULL) contributing their doc amounts.
// Canonical non-double-counted aging (verified on PGlite matrix): invoice
// (base - paid) + NOT-cash + -ON-ACCOUNT receipt (amount - applied) + -return
// + opening; no NULL in arithmetic. (base NOT minus paid AND -receipt double;
// base-paid AND -full receipt over-subtract.)
const AR_BUCKET_SQL = `SELECT customer_id, date::text AS date, due_date::text AS due_date,
                              (COALESCE(base_currency_amount, total_amount) - COALESCE(base_currency_paid, paid_amount, 0)) AS outstanding, invoice_number
                         FROM sales_invoices si
                        WHERE si.company_id = $1 AND status IN ('posted', 'partially_paid', 'paid') AND deleted_at IS NULL AND COALESCE(payment_type, 'credit') <> 'cash'
                        UNION ALL
                        SELECT id, COALESCE(opening_date, DATE '1900-01-01')::text, NULL, COALESCE(opening_balance,0), 'OPENING'
                          FROM customers c WHERE c.company_id = $1 AND COALESCE(opening_balance,0) > 0
                        UNION ALL
                        SELECT customer_id, date::text, NULL, -GREATEST(COALESCE(base_currency_amount, amount, 0) - COALESCE(base_currency_applied, amount_applied, 0), 0), 'RECEIPT'
                          FROM receipt_vouchers rv WHERE rv.company_id = $1 AND status = 'posted' AND deleted_at IS NULL
                        UNION ALL
                        SELECT customer_id, date::text, NULL, -COALESCE(NULLIF(base_currency_amount,0), total_amount,0), 'RETURN'
                          FROM sales_returns sr WHERE sr.company_id = $1 AND status = 'posted' AND deleted_at IS NULL`;

const AR_AGGREGATE_SQL = `SELECT id, name, phone, balance
                            FROM customers
                           WHERE company_id = $1`;

async function fetchDashboardData(adapter: DbAdapter, companyId: string, range: { from: Date; to: Date }): Promise<DashboardData> {
  const fromStr = formatDate(range.from);
  const toStr = formatDate(range.to);
  const durationMs = range.to.getTime() - range.from.getTime();
  const days = Math.max(1, Math.ceil(durationMs / (1000 * 60 * 60 * 24)));

  // Phase-85: one typed dashboard read on desktop (all eight SQL
  // sections main-side); CRM KPIs + assembly below are shared logic
  // duplicated only at the return, mirroring the fallback's mapping.
  if (isElectronPg()) {
    const surface = typeof window !== 'undefined' ? window.electronDB?.reports : undefined;
    if (!surface?.getDashboardData) throw new Error('RPC unavailable');
    const trendDays = Math.min(30, days);
    const trendFrom = new Date(range.to);
    trendFrom.setDate(trendFrom.getDate() - trendDays + 1);
    const res = await surface.getDashboardData({
      from: fromStr, to: toStr, trendFrom: formatDate(trendFrom), monthly: days > 60,
    });
    if (!res.success || !res.data) throw new Error(res.error || 'Dashboard read failed');
    const d = res.data as Record<string, unknown>;
    const scalars = (d.scalars || {}) as Record<string, unknown>;
    const totalRevenue = toNum(scalars.revenue);
    const totalExpenses = toNum(scalars.expenses);
    const crmDashRes = await crmApi.getCrmDashboardKpis(companyId);
    const crmDash = (crmDashRes.success && crmDashRes.data) ? (crmDashRes.data as Record<string, unknown>) : {};
    const crmLeadsCount = toNum(crmDash.leads_total);
    const crmOpportunitiesCount = toNum(crmDash.open_opportunities);
    const crmPipelineValue = toNum(crmDash.pipeline_value);
    const crmConversionRate = crmLeadsCount > 0 ? Math.round((crmOpportunitiesCount / crmLeadsCount) * 100) : 0;
    const crmWonDealsCount = toNum(crmDash.won_count);
    const crmLostDealsCount = toNum(crmDash.lost_count);
    const crmAvgDealValue = toNum(crmDash.avg_won_value);
    const stageBreakdownRes = await crmApi.getOpportunityStageBreakdown(companyId);
    const pipelineByStage: DashboardData['pipelineByStage'] = (stageBreakdownRes.success && stageBreakdownRes.data
      ? (stageBreakdownRes.data as Record<string, unknown>[]).map((r) => ({
          stage: String(r.stage),
          value: toNum(r.value),
          count: toNum(r.cnt),
        }))
      : []);
    const monthlyRevenue: DashboardData['monthlyRevenue'] = ((d.series || []) as Array<Record<string, unknown>>).map((r) => ({
      month: String(r.month ?? r.day ?? ''),
      revenue: toNum(r.revenue),
      expenses: toNum(r.expenses),
    }));
    const topProducts: DashboardData['topProducts'] = ((d.topProducts || []) as Array<Record<string, unknown>>).map((r) => ({
      name: String(r.name || ''),
      value: toNum(r.value),
    }));
    const customerAgingList: CustomerAging[] = aggregateCustomerAging(
      parseOutstandingRows({ rows: (d.arBuckets || []) as unknown[] }),
      toStr,
      ((d.arCustomers || []) as Array<Record<string, unknown>>).map((r) => ({
        id: String(r.id),
        name: String(r.name),
        phone: String(r.phone || ''),
        balance: toNum(r.balance),
      })),
    );
    const arAging: DashboardData['arAging'] = [
      { range: 'Current', amount: customerAgingList.reduce((s, c) => s + c.bucketCurrent, 0) },
      { range: '0-30', amount: customerAgingList.reduce((s, c) => s + c.bucket0to30, 0) },
      { range: '31-60', amount: customerAgingList.reduce((s, c) => s + c.bucket31to60, 0) },
      { range: '61-90', amount: customerAgingList.reduce((s, c) => s + c.bucket61to90, 0) },
      { range: '90+', amount: customerAgingList.reduce((s, c) => s + c.bucket90plus, 0) },
    ];
    const cashFlow: DashboardData['cashFlow'] = ((d.cashFlow || []) as Array<Record<string, unknown>>).map((r) => ({
      month: String(r.month ?? r.day ?? ''),
      inflow: toNum(r.inflow),
      outflow: toNum(r.outflow),
    }));
    const trendRows = (d.salesTrend || []) as Array<Record<string, unknown>>;
    const salesTrend: DashboardData['salesTrend'] = trendRows.map((r) => ({
      date: String(r.day),
      sales: toNum(r.sales),
      purchases: toNum(r.purchases),
    }));
    const profitTrend: DashboardData['profitTrend'] = trendRows.map((r) => ({
      date: String(r.day),
      profit: r.profit != null ? toNum(r.profit) : toNum(r.sales) - toNum(r.purchases),
    }));
    const categoryShare: DashboardData['categoryShare'] = ((d.categoryShare || []) as Array<Record<string, unknown>>).map((r) => ({
      name: String(r.name || 'غير مصنف'),
      value: toNum(r.value),
    }));
    return {
      totalRevenue,
      totalExpenses,
      netProfit: totalRevenue - totalExpenses,
      invoicesCount: toNum(scalars.invoices_count),
      productsCount: toNum(scalars.products_count),
      customersCount: toNum(scalars.customers_count),
      suppliersCount: toNum(scalars.suppliers_count),
      employeesCount: toNum(scalars.employees_count),
      receiptVouchersCount: toNum(scalars.receipt_vouchers_count),
      receiptVouchersTotal: toNum(scalars.receipt_vouchers_total),
      receiptVouchersDrafts: toNum(scalars.receipt_vouchers_drafts),
      paymentVouchersCount: toNum(scalars.payment_vouchers_count),
      paymentVouchersTotal: toNum(scalars.payment_vouchers_total),
      paymentVouchersDrafts: toNum(scalars.payment_vouchers_drafts),
      lowStockCount: toNum(scalars.low_stock_count),
      overdueInvoicesCount: toNum(scalars.overdue_count),
      crmLeadsCount,
      crmOpportunitiesCount,
      crmPipelineValue,
      crmConversionRate,
      crmWonDealsCount,
      crmLostDealsCount,
      crmAvgDealValue,
      pipelineByStage,
      monthlyRevenue,
      topProducts,
      arAging,
      cashFlow,
      salesTrend,
      profitTrend,
      categoryShare,
    };
  }

  // Web-fallback guard: a failed statement (e.g. tenant-gate rejection)
  // must fail the WHOLE read loudly — previously success:false results
  // degraded every affected widget to silent zeros. The hook surfaces the
  // thrown error; cachedPromise never caches rejections, so retry is clean.
  const q = async <T = Record<string, unknown>>(sql: string, params?: unknown[]) => {
    const r = await adapter.query<T>(sql, params as never[]);
    if (r.success === false) throw new Error(r.error || 'Dashboard query failed');
    return r;
  };

  // 1. Period totals (revenue, expenses, profit)
  // Same P&L definitions as ProfitAnalysisReport:
  //   revenue  = posted sales net of VAT (base currency)
  //   expenses = COGS from posted sale lines (base qty x frozen unit_cost)
  //            + posted journal legs on `expense` accounts, excluding the
  //              default COGS account (COGS already carries it)
  // Expenses previously summed purchase invoices only, so cost of goods and
  // every expense booked through vouchers/payroll/depreciation never reached
  // the dashboard card. Tenant tables are alias-scoped for the raw-SQL gate.
  const [revResult, expResult, invResult] = await Promise.all([
    q<{ revenue: string | number }>(
      `SELECT COALESCE(SUM(COALESCE(si.base_currency_amount, si.total_amount) - COALESCE(si.vat_amount * NULLIF(si.exchange_rate, 0), si.vat_amount, 0)), 0) AS revenue
         FROM sales_invoices si
        WHERE si.company_id = $1 AND si.date >= $2 AND si.date <= $3
          AND si.status IN ('posted', 'partially_paid', 'paid') AND si.deleted_at IS NULL`,
      [companyId, fromStr, toStr],
    ),
    q<{ cogs: string | number; opex: string | number }>(
      `SELECT (SELECT COALESCE(SUM(COALESCE(NULLIF(sil.base_quantity, 0), sil.quantity) * COALESCE(sil.unit_cost, 0)), 0)
                 FROM sales_invoice_lines sil
                 JOIN sales_invoices si ON si.id = sil.invoice_id
                WHERE si.company_id = $1 AND si.date >= $2 AND si.date <= $3
                  AND si.status IN ('posted', 'partially_paid', 'paid') AND si.deleted_at IS NULL) AS cogs,
              (SELECT COALESCE(SUM(je.debit - je.credit), 0)
                 FROM journal_entries je
                 JOIN transactions t ON t.id = je.transaction_id
                 JOIN accounts a ON a.id = je.account_id
                WHERE je.company_id = $1 AND t.company_id = $1 AND a.company_id = $1
                  AND a.type = 'expense' AND t.status = 'posted' AND t.deleted_at IS NULL
                  AND t.date >= $2 AND t.date <= $3
                  AND NOT (a.code = '51101' OR a.id IN (SELECT da.account_id FROM default_accounts da WHERE da.company_id = $1 AND da.function_key = 'default_cogs' AND da.account_id IS NOT NULL))) AS opex`,
      [companyId, fromStr, toStr],
    ),
    q<{ cnt: string | number }>(
      `SELECT COUNT(*)::int AS cnt
         FROM sales_invoices
        WHERE company_id = $1 AND date >= $2 AND date <= $3 AND deleted_at IS NULL`,
      [companyId, fromStr, toStr],
    ),
  ]);
  const totalRevenue = toNum(revResult.rows?.[0]?.revenue);
  const totalExpenses = toNum(expResult.rows?.[0]?.cogs) + toNum(expResult.rows?.[0]?.opex);
  const netProfit = totalRevenue - totalExpenses;
  const invoicesCount = toNum(invResult.rows?.[0]?.cnt);

  // 2. Master counts (customers, suppliers, employees, products, low stock, overdue)
  const [custResult, suppResult, empResult, prodResult, overdueResult, lowStockResult, receiptVoucherResult, paymentVoucherResult] = await Promise.all([
    q<{ cnt: string | number }>(`SELECT COUNT(*)::int AS cnt FROM customers WHERE company_id = $1`, [companyId]),
    q<{ cnt: string | number }>(`SELECT COUNT(*)::int AS cnt FROM suppliers WHERE company_id = $1`, [companyId]),
    q<{ cnt: string | number }>(`SELECT COUNT(*)::int AS cnt FROM employees WHERE company_id = $1`, [companyId]),
    q<{ cnt: string | number }>(`SELECT COUNT(*)::int AS cnt FROM products WHERE company_id = $1 AND is_active = true`, [companyId]),
    q<{ cnt: string | number }>(
      `SELECT COUNT(*)::int AS cnt
         FROM sales_invoices
        WHERE company_id = $1
          AND status NOT IN ('paid', 'cancelled') AND deleted_at IS NULL
          AND due_date < CURRENT_DATE
          AND paid_amount < total_amount`,
      [companyId],
    ),
    q<{ cnt: string | number }>(
      `SELECT COUNT(*)::int AS cnt
         FROM stock s JOIN products p ON s.product_id = p.id
        WHERE p.company_id = $1 AND s.company_id = $1 AND p.is_active = true
          AND s.min_stock_alert IS NOT NULL
          AND s.quantity <= s.min_stock_alert`,
      [companyId],
    ),
    q<{ cnt: string | number; total: string | number; drafts: string | number }>(
      `SELECT COUNT(*) FILTER (WHERE rv.status = 'posted')::int AS cnt,
              COALESCE(SUM(CASE WHEN rv.status = 'posted' THEN COALESCE(NULLIF(rv.base_currency_amount, 0), rv.amount) ELSE 0 END), 0) AS total,
              COUNT(*) FILTER (WHERE rv.status = 'draft')::int AS drafts
         FROM receipt_vouchers rv
        WHERE rv.company_id = $1 AND rv.date >= $2 AND rv.date <= $3 AND rv.deleted_at IS NULL`,
      [companyId, fromStr, toStr],
    ),
    q<{ cnt: string | number; total: string | number; drafts: string | number }>(
      `SELECT COUNT(*) FILTER (WHERE pv.status = 'posted')::int AS cnt,
              COALESCE(SUM(CASE WHEN pv.status = 'posted' THEN COALESCE(NULLIF(pv.base_currency_amount, 0), pv.amount) ELSE 0 END), 0) AS total,
              COUNT(*) FILTER (WHERE pv.status = 'draft')::int AS drafts
         FROM payment_vouchers pv
        WHERE pv.company_id = $1 AND pv.date >= $2 AND pv.date <= $3 AND pv.deleted_at IS NULL`,
      [companyId, fromStr, toStr],
    ),
  ]);
  const customersCount = toNum(custResult.rows?.[0]?.cnt);
  const suppliersCount = toNum(suppResult.rows?.[0]?.cnt);
  const employeesCount = toNum(empResult.rows?.[0]?.cnt);
  const productsCount = toNum(prodResult.rows?.[0]?.cnt);
  const overdueInvoicesCount = toNum(overdueResult.rows?.[0]?.cnt);
  const lowStockCount = toNum(lowStockResult.rows?.[0]?.cnt);
  const receiptVouchersCount = toNum(receiptVoucherResult.rows?.[0]?.cnt);
  const receiptVouchersTotal = toNum(receiptVoucherResult.rows?.[0]?.total);
  const receiptVouchersDrafts = toNum(receiptVoucherResult.rows?.[0]?.drafts);
  const paymentVouchersCount = toNum(paymentVoucherResult.rows?.[0]?.cnt);
  const paymentVouchersTotal = toNum(paymentVoucherResult.rows?.[0]?.total);
  const paymentVouchersDrafts = toNum(paymentVoucherResult.rows?.[0]?.drafts);

  // CRM KPIs — single source of truth via crmApi (Phase A6: unified API)
  const crmDashRes = await crmApi.getCrmDashboardKpis(companyId);
  const crmDash = (crmDashRes.success && crmDashRes.data) ? (crmDashRes.data as Record<string, unknown>) : {};
  const crmLeadsCount = toNum(crmDash.leads_total);
  const crmOpportunitiesCount = toNum(crmDash.open_opportunities);
  const crmPipelineValue = toNum(crmDash.pipeline_value);
  const crmConversionRate = crmLeadsCount > 0 ? Math.round((crmOpportunitiesCount / crmLeadsCount) * 100) : 0;
  const crmWonDealsCount = toNum(crmDash.won_count);
  const crmLostDealsCount = toNum(crmDash.lost_count);
  const crmAvgDealValue = toNum(crmDash.avg_won_value);

  const stageBreakdownRes = await crmApi.getOpportunityStageBreakdown(companyId);
  const pipelineByStage: DashboardData['pipelineByStage'] = (stageBreakdownRes.success && stageBreakdownRes.data
    ? (stageBreakdownRes.data as Record<string, unknown>[]).map((r) => ({
        stage: String(r.stage),
        value: toNum(r.value),
        count: toNum(r.cnt),
      }))
    : []);

  // 3. Series buckets (monthly when the period spans >60 days, otherwise daily)
  // Each source aggregates in its own CTE (revenue = posted net; expenses =
  // COGS + operating expenses). The old months x sales x purchases join
  // fanned out and multiplied both sums when a bucket held several invoices.
  const showMonthly = days > 60;
  const monthlyRevenue: DashboardData['monthlyRevenue'] = [];
  const seriesRes = await (showMonthly
    ? q<{ month: string; revenue: string | number; expenses: string | number }>(
        `WITH months AS (
           SELECT generate_series(
             date_trunc('month', $2::date),
             date_trunc('month', $3::date),
             '1 month'::interval
           ) AS m
         ),
         rev AS (
           SELECT to_char(si.date, 'YYYY-MM') AS ym,
                  COALESCE(SUM(COALESCE(si.base_currency_amount, si.total_amount) - COALESCE(si.vat_amount * NULLIF(si.exchange_rate, 0), si.vat_amount, 0)), 0) AS revenue
             FROM sales_invoices si
            WHERE si.company_id = $1 AND si.date >= $2 AND si.date <= $3
              AND si.status IN ('posted', 'partially_paid', 'paid') AND si.deleted_at IS NULL
            GROUP BY 1
         ),
         cogs AS (
           SELECT to_char(si.date, 'YYYY-MM') AS ym,
                  COALESCE(SUM(COALESCE(NULLIF(sil.base_quantity, 0), sil.quantity) * COALESCE(sil.unit_cost, 0)), 0) AS cogs
             FROM sales_invoice_lines sil
             JOIN sales_invoices si ON si.id = sil.invoice_id
            WHERE si.company_id = $1 AND si.date >= $2 AND si.date <= $3
              AND si.status IN ('posted', 'partially_paid', 'paid') AND si.deleted_at IS NULL
            GROUP BY 1
         ),
         exp AS (
           SELECT to_char(t.date, 'YYYY-MM') AS ym,
                  COALESCE(SUM(je.debit - je.credit), 0) AS exp
             FROM journal_entries je
             JOIN transactions t ON t.id = je.transaction_id
             JOIN accounts a ON a.id = je.account_id
            WHERE je.company_id = $1 AND t.company_id = $1 AND a.company_id = $1
              AND a.type = 'expense' AND t.status = 'posted' AND t.deleted_at IS NULL
              AND t.date >= $2 AND t.date <= $3
              AND NOT (a.code = '51101' OR a.id IN (SELECT da.account_id FROM default_accounts da WHERE da.company_id = $1 AND da.function_key = 'default_cogs' AND da.account_id IS NOT NULL))
            GROUP BY 1
         )
         SELECT to_char(months.m, 'YYYY-MM') AS month,
                COALESCE(rev.revenue, 0) AS revenue,
                COALESCE(cogs.cogs, 0) + COALESCE(exp.exp, 0) AS expenses
           FROM months
           LEFT JOIN rev ON rev.ym = to_char(months.m, 'YYYY-MM')
           LEFT JOIN cogs ON cogs.ym = to_char(months.m, 'YYYY-MM')
           LEFT JOIN exp ON exp.ym = to_char(months.m, 'YYYY-MM')
          ORDER BY months.m`,
        [companyId, fromStr, toStr],
      )
    : q<{ day: string; revenue: string | number; expenses: string | number }>(
        `WITH days AS (
           SELECT generate_series($2::date, $3::date, '1 day'::interval)::date AS d
         ),
         rev AS (
           SELECT si.date::date AS day,
                  COALESCE(SUM(COALESCE(si.base_currency_amount, si.total_amount) - COALESCE(si.vat_amount * NULLIF(si.exchange_rate, 0), si.vat_amount, 0)), 0) AS revenue
             FROM sales_invoices si
            WHERE si.company_id = $1 AND si.date >= $2 AND si.date <= $3
              AND si.status IN ('posted', 'partially_paid', 'paid') AND si.deleted_at IS NULL
            GROUP BY 1
         ),
         cogs AS (
           SELECT si.date::date AS day,
                  COALESCE(SUM(COALESCE(NULLIF(sil.base_quantity, 0), sil.quantity) * COALESCE(sil.unit_cost, 0)), 0) AS cogs
             FROM sales_invoice_lines sil
             JOIN sales_invoices si ON si.id = sil.invoice_id
            WHERE si.company_id = $1 AND si.date >= $2 AND si.date <= $3
              AND si.status IN ('posted', 'partially_paid', 'paid') AND si.deleted_at IS NULL
            GROUP BY 1
         ),
         exp AS (
           SELECT t.date::date AS day,
                  COALESCE(SUM(je.debit - je.credit), 0) AS exp
             FROM journal_entries je
             JOIN transactions t ON t.id = je.transaction_id
             JOIN accounts a ON a.id = je.account_id
            WHERE je.company_id = $1 AND t.company_id = $1 AND a.company_id = $1
              AND a.type = 'expense' AND t.status = 'posted' AND t.deleted_at IS NULL
              AND t.date >= $2 AND t.date <= $3
              AND NOT (a.code = '51101' OR a.id IN (SELECT da.account_id FROM default_accounts da WHERE da.company_id = $1 AND da.function_key = 'default_cogs' AND da.account_id IS NOT NULL))
            GROUP BY 1
         )
         SELECT to_char(days.d, 'YYYY-MM-DD') AS day,
                COALESCE(rev.revenue, 0) AS revenue,
                COALESCE(cogs.cogs, 0) + COALESCE(exp.exp, 0) AS expenses
           FROM days
           LEFT JOIN rev ON rev.day = days.d
           LEFT JOIN cogs ON cogs.day = days.d
           LEFT JOIN exp ON exp.day = days.d
          ORDER BY days.d`,
        [companyId, fromStr, toStr],
      ));
  const seriesRows = (seriesRes.rows || []) as Array<Record<string, unknown>>;
  monthlyRevenue.push(...seriesRows.map((r) => ({
    month: String(r.month ?? r.day ?? ''),
    revenue: toNum(r.revenue),
    expenses: toNum(r.expenses),
  })));

  // 4. Top products (top 5 by sales)
  const topProdResult = await q<{ name: string; value: string | number }>(
    `SELECT p.name_ar AS name, COALESCE(SUM(COALESCE(sil.base_currency_line_total, sil.line_total)), 0) AS value
       FROM products p
       JOIN sales_invoice_lines sil ON sil.product_id = p.id
       JOIN sales_invoices si ON sil.invoice_id = si.id AND si.company_id = $1
      WHERE p.company_id = $1
        AND si.date >= $2 AND si.date <= $3
        AND si.status IN ('posted', 'partially_paid', 'paid') AND si.deleted_at IS NULL
      GROUP BY p.id, p.name_ar
      ORDER BY value DESC
      LIMIT 5`,
    [companyId, fromStr, toStr],
  );
  const topProducts: DashboardData['topProducts'] = (topProdResult.rows || []).map((r) => ({
    name: String(r.name || ''),
    value: toNum(r.value),
  }));

  // 5. AR Aging (use real aging.ts logic)
  const arCustomersResult = await q<{ id: string; name: string; phone: string; balance: string | number }>(
    AR_AGGREGATE_SQL,
    [companyId],
  );
  const arInvoicesResult = await q<{
    customer_id: string;
    date: string;
    due_date: string | null;
    outstanding: string | number;
    invoice_number: string;
  }>(AR_BUCKET_SQL, [companyId]);
  const customerAgingList: CustomerAging[] = aggregateCustomerAging(
    parseOutstandingRows(arInvoicesResult),
    toStr,
    (arCustomersResult.rows || []).map((r) => ({
      id: r.id,
      name: r.name,
      phone: r.phone || '',
      balance: toNum(r.balance),
    })),
  );
  const arAging: DashboardData['arAging'] = [
    { range: 'Current', amount: customerAgingList.reduce((s, c) => s + c.bucketCurrent, 0) },
    { range: '0-30', amount: customerAgingList.reduce((s, c) => s + c.bucket0to30, 0) },
    { range: '31-60', amount: customerAgingList.reduce((s, c) => s + c.bucket31to60, 0) },
    { range: '61-90', amount: customerAgingList.reduce((s, c) => s + c.bucket61to90, 0) },
    { range: '90+', amount: customerAgingList.reduce((s, c) => s + c.bucket90plus, 0) },
  ];

  // 6. Cash flow (cash accounts: codes 111* or 112*) — monthly or daily
  const cashFlow: DashboardData['cashFlow'] = [];
  const cfRes = await (showMonthly
    ? q<{ month: string; inflow: string | number; outflow: string | number }>(
      `WITH months AS (
         SELECT generate_series(
           date_trunc('month', $2::date),
           date_trunc('month', $3::date),
           '1 month'::interval
         ) AS m
       )
       SELECT TO_CHAR(months.m, 'YYYY-MM') AS month,
              COALESCE(SUM(je.credit) FILTER (WHERE je.credit > 0), 0) AS inflow,
              COALESCE(SUM(je.debit) FILTER (WHERE je.debit > 0), 0) AS outflow
         FROM months
         LEFT JOIN journal_entries je ON je.company_id = $1
              AND EXISTS (SELECT 1 FROM transactions t WHERE t.id = je.transaction_id AND t.company_id = $1 AND t.status = 'posted' AND t.deleted_at IS NULL) AND date_trunc('month', je.created_at) = months.m
         LEFT JOIN accounts a ON je.account_id = a.id AND a.company_id = $1
               AND (a.name_ar ILIKE '%صندوق%' OR a.name_ar ILIKE '%نقد%' OR a.name_ar ILIKE '%خزينة%' OR a.name_en ILIKE '%cash%' OR a.name_en ILIKE '%treasury%')
          WHERE je.id IS NULL OR a.id IS NOT NULL
         GROUP BY months.m
         ORDER BY months.m`,
       [companyId, fromStr, toStr],
     )
    : q<{ day: string; inflow: string | number; outflow: string | number }>(
       `WITH days AS (
          SELECT generate_series($2::date, $3::date, '1 day'::interval)::date AS d
        )
        SELECT TO_CHAR(days.d, 'YYYY-MM-DD') AS day,
               COALESCE(SUM(je.credit) FILTER (WHERE je.credit > 0), 0) AS inflow,
               COALESCE(SUM(je.debit) FILTER (WHERE je.debit > 0), 0) AS outflow
          FROM days
          LEFT JOIN journal_entries je ON je.company_id = $1
               AND EXISTS (SELECT 1 FROM transactions t WHERE t.id = je.transaction_id AND t.company_id = $1 AND t.status = 'posted' AND t.deleted_at IS NULL) AND je.created_at::date = days.d
          LEFT JOIN accounts a ON je.account_id = a.id AND a.company_id = $1
               AND (a.name_ar ILIKE '%صندوق%' OR a.name_ar ILIKE '%نقد%' OR a.name_ar ILIKE '%خزينة%' OR a.name_en ILIKE '%cash%' OR a.name_en ILIKE '%treasury%')
        GROUP BY days.d
        ORDER BY days.d`,
      [companyId, fromStr, toStr],
    ));
  const cfRows = (cfRes.rows || []) as Array<Record<string, unknown>>;
  cashFlow.push(...cfRows.map((r) => ({ month: String(r.month ?? r.day ?? ''), inflow: toNum(r.inflow), outflow: toNum(r.outflow) })));

  // 7. Trend (daily, last min(30, days) days): sales = posted net revenue,
  // purchases = posted purchase invoices, profit = sales - COGS - operating
  // expenses (KPI basis). Separate CTEs prevent join fan-out per day.
  const trendDays = Math.min(30, days);
  const trendFrom = new Date(range.to);
  trendFrom.setDate(trendFrom.getDate() - trendDays + 1);
  const trendFromStr = formatDate(trendFrom);
  const trendResult = await q<{ day: string; sales: string | number; purchases: string | number; profit: string | number }>(
    `WITH days AS (
       SELECT generate_series($2::date, $3::date, '1 day'::interval)::date AS d
     ),
     sales AS (
       SELECT si.date::date AS day,
              COALESCE(SUM(COALESCE(si.base_currency_amount, si.total_amount) - COALESCE(si.vat_amount * NULLIF(si.exchange_rate, 0), si.vat_amount, 0)), 0) AS sales
         FROM sales_invoices si
        WHERE si.company_id = $1 AND si.date >= $2 AND si.date <= $3
          AND si.status IN ('posted', 'partially_paid', 'paid') AND si.deleted_at IS NULL
        GROUP BY 1
     ),
     purch AS (
       SELECT pi.date::date AS day,
              COALESCE(SUM(COALESCE(pi.base_currency_amount, pi.total_amount)), 0) AS purchases
         FROM purchase_invoices pi
        WHERE pi.company_id = $1 AND pi.date >= $2 AND pi.date <= $3
          AND pi.status IN ('posted', 'partially_paid', 'paid') AND pi.deleted_at IS NULL
        GROUP BY 1
     ),
     cogs AS (
       SELECT si.date::date AS day,
              COALESCE(SUM(COALESCE(NULLIF(sil.base_quantity, 0), sil.quantity) * COALESCE(sil.unit_cost, 0)), 0) AS cogs
         FROM sales_invoice_lines sil
         JOIN sales_invoices si ON si.id = sil.invoice_id
        WHERE si.company_id = $1 AND si.date >= $2 AND si.date <= $3
          AND si.status IN ('posted', 'partially_paid', 'paid') AND si.deleted_at IS NULL
        GROUP BY 1
     ),
     exp AS (
       SELECT t.date::date AS day,
              COALESCE(SUM(je.debit - je.credit), 0) AS exp
         FROM journal_entries je
         JOIN transactions t ON t.id = je.transaction_id
         JOIN accounts a ON a.id = je.account_id
        WHERE je.company_id = $1 AND t.company_id = $1 AND a.company_id = $1
          AND a.type = 'expense' AND t.status = 'posted' AND t.deleted_at IS NULL
          AND t.date >= $2 AND t.date <= $3
          AND NOT (a.code = '51101' OR a.id IN (SELECT da.account_id FROM default_accounts da WHERE da.company_id = $1 AND da.function_key = 'default_cogs' AND da.account_id IS NOT NULL))
        GROUP BY 1
     )
     SELECT to_char(days.d, 'YYYY-MM-DD') AS day,
            COALESCE(sales.sales, 0) AS sales,
            COALESCE(purch.purchases, 0) AS purchases,
            COALESCE(sales.sales, 0) - COALESCE(cogs.cogs, 0) - COALESCE(exp.exp, 0) AS profit
       FROM days
       LEFT JOIN sales ON sales.day = days.d
       LEFT JOIN purch ON purch.day = days.d
       LEFT JOIN cogs ON cogs.day = days.d
       LEFT JOIN exp ON exp.day = days.d
      ORDER BY days.d`,
    [companyId, trendFromStr, toStr],
  );
  const trendRows = (trendResult.rows || []) as Array<Record<string, unknown>>;
  const salesTrend: DashboardData['salesTrend'] = trendRows.map((r) => ({
    date: String(r.day),
    sales: toNum(r.sales),
    purchases: toNum(r.purchases),
  }));
  const profitTrend: DashboardData['profitTrend'] = trendRows.map((r) => ({
    date: String(r.day),
    profit: r.profit != null ? toNum(r.profit) : toNum(r.sales) - toNum(r.purchases),
  }));

  // 8. Category share (top 6 by stock value, joining product_categories)
  const catResult = await q<{ name: string; value: string | number }>(
    `SELECT COALESCE(pc.name, 'غير مصنف') AS name,
            COALESCE(SUM(s.quantity * p.cost_price), 0) AS value
       FROM stock s
       JOIN products p ON s.product_id = p.id
       LEFT JOIN product_product_categories ppc ON ppc.product_id = p.id
       LEFT JOIN product_categories pc ON ppc.category_id = pc.id AND pc.company_id = $1
      WHERE p.company_id = $1 AND s.company_id = $1
      GROUP BY pc.name
      ORDER BY value DESC
      LIMIT 6`,
    [companyId],
  );
  const categoryShare: DashboardData['categoryShare'] = (catResult.rows || []).map((r) => ({
    name: String(r.name || 'غير مصنف'),
    value: toNum(r.value),
  }));

  return {
    totalRevenue,
    totalExpenses,
    netProfit,
    invoicesCount,
    productsCount,
    customersCount,
    suppliersCount,
    employeesCount,
    receiptVouchersCount,
    receiptVouchersTotal,
    receiptVouchersDrafts,
    paymentVouchersCount,
    paymentVouchersTotal,
    paymentVouchersDrafts,
    lowStockCount,
    overdueInvoicesCount,
    crmLeadsCount,
    crmOpportunitiesCount,
    crmPipelineValue,
    crmConversionRate,
    crmWonDealsCount,
    crmLostDealsCount,
    crmAvgDealValue,
    pipelineByStage,
    monthlyRevenue,
    topProducts,
    arAging,
    cashFlow,
    salesTrend,
    profitTrend,
    categoryShare,
  };
}
