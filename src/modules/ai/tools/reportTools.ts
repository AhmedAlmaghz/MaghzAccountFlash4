import type { ToolDefinition } from '../types';
import { localToday, localDateParts } from '../engine/dateUtils';
import { toDateString } from '@/core/utils/mapPgRow';
import { accountingApi } from '@/modules/accounting/api';
import { accountingService } from '@/modules/accounting/services';
import { salesApi } from '@/modules/sales/api';
import { purchasesApi } from '@/modules/purchases/api';
import { inventoryApi } from '@/modules/inventory/api';
import { hrApi } from '@/modules/hr/api';
import { manufacturingApi } from '@/modules/manufacturing/api';
import {
  guardedQuery,
  num,
  pct,
  dateRange,
  BASE_AMOUNT_SUM,
} from './reportCommon';
import { getDefaultAccountId } from '@/core/utils/journalEntryGenerator';

const EMPTY_PARAMS: Record<string, unknown> = { type: 'object', properties: {} };
async function fetchInvoiceAnalysis(companyId: string, from: string, to: string) {
  
  const res = await guardedQuery(`
    SELECT
      i.id, i.invoice_number, i.date, i.total_amount, i.paid_amount, i.status,
      i.currency_code, i.exchange_rate, i.base_currency_amount,
      c.name AS customer_name, c.id AS customer_id,
      COALESCE(i.total_amount, 0) - COALESCE(i.paid_amount, 0) AS outstanding
    FROM sales_invoices i
    LEFT JOIN customers c ON i.customer_id = c.id
    WHERE i.company_id = $1::uuid
      AND i.date BETWEEN $2 AND $3
      AND i.status != 'cancelled'
    ORDER BY i.date DESC
  `, [companyId, from, to]);
  if (!res.success) return null;

  const rows = res.rows || [];
  const totalRevenue = rows.reduce((s: number, r: Record<string, unknown>) => s + num(r.total_amount), 0);
  const totalPaid = rows.reduce((s: number, r: Record<string, unknown>) => s + num(r.paid_amount), 0);
  const totalOutstanding = totalRevenue - totalPaid;
  const count = rows.length;
  const avgInvoice = count > 0 ? totalRevenue / count : 0;

  // Currency breakdown (base equivalent)
  const currencyMap = new Map<string, { amount: number; baseAmount: number; count: number }>();
  for (const r of rows) {
    const code = String(r.currency_code || 'YER');
    const entry = currencyMap.get(code) || { amount: 0, baseAmount: 0, count: 0 };
    entry.amount += num(r.total_amount);
    // P3 fix: `||` treated a stored 0 base amount as absent and substituted
    // the FOREIGN-currency total into the base-equivalent sum (mixed
    // denominations). `??` only falls back on null/undefined.
    const base = (r.base_currency_amount ?? r.total_amount) as unknown;
    entry.baseAmount += num(base);
    entry.count += 1;
    currencyMap.set(code, entry);
  }
  const currencies = Array.from(currencyMap.entries()).map(([code, d]) => ({
    currency: code, amount: Math.round(d.amount * 100) / 100,
    baseEquivalent: Math.round(d.baseAmount * 100) / 100, count: d.count,
  }));

  // Top customers by revenue
  const custMap = new Map<string, { name: string; revenue: number; count: number }>();
  for (const r of rows) {
    const cid = String(r.customer_id || '');
    if (!cid) continue;
    const entry = custMap.get(cid) || { name: String(r.customer_name || ''), revenue: 0, count: 0 };
    entry.revenue += num(r.total_amount);
    entry.count += 1;
    custMap.set(cid, entry);
  }
  const topCustomers = Array.from(custMap.entries())
    .map(([, d]) => d)
    .sort((a, b) => b.revenue - a.revenue)
    .slice(0, 10);

  // Monthly trend
  const monthMap = new Map<string, number>();
  for (const r of rows) {
    const m = String(r.date || '').substring(0, 7);
    if (m) monthMap.set(m, (monthMap.get(m) || 0) + num(r.total_amount));
  }
  const monthlyTrend = Array.from(monthMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, revenue]) => ({ month, revenue: Math.round(revenue * 100) / 100 }));

  return {
    count, totalRevenue: Math.round(totalRevenue * 100) / 100,
    totalPaid: Math.round(totalPaid * 100) / 100,
    totalOutstanding: Math.round(totalOutstanding * 100) / 100,
    avgInvoice: Math.round(avgInvoice * 100) / 100,
    currencies, topCustomers, monthlyTrend,
  };
}

export const reportTools: ToolDefinition[] = [

  // ═══════════════════════════════════════════════════════════════════════════
  // المحاسبة — Accounting Reports
  // ═══════════════════════════════════════════════════════════════════════════
  {
    name: 'accounting.trial_balance',
    labelAr: 'ميزان المراجعة',
    descriptionAr: 'يعرض ميزان المراجعة لكافة الحسابات حتى تاريخ معين: دين، دائن، ورصيد لكل حساب. — نفس بيانات accounting.get_trial_balance القانونية؛ فضّلها عند التعارض.',
    permission: 'accounting.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        asOfDate: { type: 'string', description: 'تاريخ حتى (YYYY-MM-DD، اختياري — افتراضياً حتى اليوم)' },
      },
    },
    execute: async (args, _ctx) => {
      // Use service layer instead of direct API for better business logic enforcement
      const res = await accountingService.getTrialBalance(typeof args.asOfDate === 'string' ? args.asOfDate : undefined);
      if (!res.success || !res.data) return { error: 'فشل جلب ميزان المراجعة' };
      const totalDebit = res.data.reduce((s: number, r: Record<string, unknown>) => s + num(r.debit), 0);
      const totalCredit = res.data.reduce((s: number, r: Record<string, unknown>) => s + num(r.credit), 0);
      return {
        accountCount: res.data.length,
        totalDebit: Math.round(totalDebit * 100) / 100,
        totalCredit: Math.round(totalCredit * 100) / 100,
        isBalanced: Math.abs(totalDebit - totalCredit) < 0.01,
        accounts: res.data.slice(0, 100).map((a: Record<string, unknown>) => ({
          code: String(a.code), name: String(a.account_name),
          debit: num(a.debit), credit: num(a.credit), balance: num(a.balance),
        })),
        note: res.data.length > 100 ? `أول 100 حساب من ${res.data.length}` : undefined,
      };
    },
  },

  {
    name: 'accounting.balance_sheet',
    labelAr: 'الميزانية العمومية',
    descriptionAr: 'يعرض الميزانية العمومية: الأصول، الخصوم، وحقوق الملكية حتى تاريخ معين مع إجمالي كل فئة.',
    permission: 'accounting.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        asOfDate: { type: 'string', description: 'تاريخ حتى (YYYY-MM-DD، اختياري)' },
      },
    },
    execute: async (args, _ctx) => {
      // Use service layer instead of direct API for better business logic enforcement
      const res = await accountingService.getBalanceSheet(typeof args.asOfDate === 'string' ? args.asOfDate : undefined);
      if (!res.success || !res.data) return { error: 'فشل جلب الميزانية' };
      const assets = res.data.filter((a: Record<string, unknown>) => a.type === 'asset').map((a: Record<string, unknown>) => ({ code: String(a.code), name: String(a.name_ar), balance: num(a.balance) }));
      const liabilities = res.data.filter((a: Record<string, unknown>) => a.type === 'liability').map((a: Record<string, unknown>) => ({ code: String(a.code), name: String(a.name_ar), balance: num(a.balance) }));
      const equity = res.data.filter((a: Record<string, unknown>) => a.type === 'equity').map((a: Record<string, unknown>) => ({ code: String(a.code), name: String(a.name_ar), balance: num(a.balance) }));
      return {
        totalAssets: Math.round(assets.reduce((s, a) => s + a.balance, 0) * 100) / 100,
        totalLiabilities: Math.round(liabilities.reduce((s, a) => s + a.balance, 0) * 100) / 100,
        totalEquity: Math.round(equity.reduce((s, a) => s + a.balance, 0) * 100) / 100,
        isBalanced: Math.abs(assets.reduce((s, a) => s + a.balance, 0) - liabilities.reduce((s, a) => s + a.balance, 0) - equity.reduce((s, a) => s + a.balance, 0)) < 0.01,
        assetCount: assets.length, liabilityCount: liabilities.length, equityCount: equity.length,
        assets: assets.slice(0, 50), liabilities: liabilities.slice(0, 50), equity: equity.slice(0, 50),
      };
    },
  },

  {
    name: 'accounting.profit_loss',
    labelAr: 'قائمة الأرباح والخسائر',
    descriptionAr: 'يعرض قائمة الدخل (الأرباح والخسائر) لفترة محددة: الإيرادات، المصروفات، وصافي الربح مع المقارنة بالفترة السابقة. — نفس بيانات accounting.get_profit_loss القانونية؛ فضّلها عند التعارض.',
    permission: 'accounting.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        startDate: { type: 'string', description: 'تاريخ البداية YYYY-MM-DD (اختياري)' },
        endDate: { type: 'string', description: 'تاريخ النهاية YYYY-MM-DD (اختياري)' },
      },
    },
    execute: async (args, _ctx) => {
      const { from, to } = dateRange(args.startDate as string | undefined, args.endDate as string | undefined);
      // Use service layer instead of direct API for better business logic enforcement
      const res = await accountingService.getProfitLoss(from, to);
      if (!res.success || !res.data) return { error: 'فشل جلب قائمة الدخل' };

      const revenues = res.data.filter((a: Record<string, unknown>) => a.type === 'revenue');
      const expenses = res.data.filter((a: Record<string, unknown>) => a.type === 'expense');
      const totalRevenue = revenues.reduce((s: number, a: Record<string, unknown>) => s + num(a.balance), 0);
      const totalExpenses = expenses.reduce((s: number, a: Record<string, unknown>) => s + num(a.balance), 0);

      // Previous period for comparison (same length, prior period)
      const daysDiff = (new Date(to).getTime() - new Date(from).getTime()) / (1000 * 86400);
      const prevTo = new Date(from);
      prevTo.setDate(prevTo.getDate() - 1);
      const prevFrom = new Date(prevTo);
      prevFrom.setDate(prevFrom.getDate() - Math.max(Math.round(daysDiff), 1));
      const prevRes = await accountingService.getProfitLoss(
        toDateString(prevFrom) ?? localToday(), toDateString(prevTo) ?? localToday());

      let prevRevenue = 0;
      let prevExpenses = 0;
      if (prevRes.success && prevRes.data) {
        prevRevenue = prevRes.data.filter((a: Record<string, unknown>) => a.type === 'revenue').reduce((s: number, a: Record<string, unknown>) => s + num(a.balance), 0);
        prevExpenses = prevRes.data.filter((a: Record<string, unknown>) => a.type === 'expense').reduce((s: number, a: Record<string, unknown>) => s + num(a.balance), 0);
      }

      return {
        period: { from, to },
        totalRevenue: Math.round(totalRevenue * 100) / 100,
        totalExpenses: Math.round(totalExpenses * 100) / 100,
        netProfit: Math.round((totalRevenue - totalExpenses) * 100) / 100,
        revenueChange: prevRevenue > 0 ? Math.round(((totalRevenue - prevRevenue) / prevRevenue) * 10000) / 100 : undefined,
        expenseChange: prevExpenses > 0 ? Math.round(((totalExpenses - prevExpenses) / prevExpenses) * 10000) / 100 : undefined,
        revenueCount: revenues.length, expenseCount: expenses.length,
        // P3 fix: the service returns RAW snake_case rows (name_ar/balance) —
        // the old mapping read camelCase nameAr and rendered every account
        // name as undefined (totals were right, labels were not).
        revenues: revenues.slice(0, 50).map(a => ({ code: a.code, name: (a.name_ar ?? a.nameAr) as unknown, amount: a.balance })),
        expenses: expenses.slice(0, 50).map(a => ({ code: a.code, name: (a.name_ar ?? a.nameAr) as unknown, amount: a.balance })),
      };
    },
  },

  {
    name: 'accounting.account_ledger',
    labelAr: 'كشف حساب',
    descriptionAr: 'يعرض كشف حساب لحساب معين مع الرصيد الجاري — لكل حركة: التاريخ، البيان، دين، دائن، الرصيد.',
    permission: 'accounting.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        accountId: { type: 'string', description: 'معرف الحساب (مطلوب)' },
        startDate: { type: 'string', description: 'تاريخ البداية YYYY-MM-DD (اختياري)' },
        endDate: { type: 'string', description: 'تاريخ النهاية YYYY-MM-DD (اختياري)' },
      },
    },
    execute: async (args, ctx) => {
      const accountId = typeof args.accountId === 'string' && args.accountId ? args.accountId : '';
      if (!accountId) return { error: 'معرف الحساب مطلوب' };
      const res = await accountingApi.getAccountLedger(accountId, ctx.companyId,
        typeof args.startDate === 'string' ? args.startDate : undefined,
        typeof args.endDate === 'string' ? args.endDate : undefined);
      if (!res.success || !res.data) return { error: res.error || 'فشل جلب كشف الحساب' };
      const totalDebit = res.data.reduce((s, r) => s + r.debit, 0);
      const totalCredit = res.data.reduce((s, r) => s + r.credit, 0);
      return {
        entryCount: res.data.length,
        totalDebit: Math.round(totalDebit * 100) / 100,
        totalCredit: Math.round(totalCredit * 100) / 100,
        closingBalance: res.data.length > 0 ? res.data[res.data.length - 1].balance : 0,
        entries: res.data.slice(0, 200).map(e => ({
          date: e.date, reference: e.reference, description: e.description,
          debit: e.debit, credit: e.credit, balance: e.balance,
        })),
        note: res.data.length > 200 ? `أول 200 حركة من ${res.data.length}` : undefined,
      };
    },
  },

  {
    name: 'accounting.journal_register',
    labelAr: 'سجل القيود اليومية',
    descriptionAr: 'يعرض سجل القيود اليومية (دفتر اليومية) لفترة زمنية مع تفاصيل الحسابات المدينة والدائنة.',
    permission: 'accounting.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        startDate: { type: 'string', description: 'تاريخ البداية YYYY-MM-DD (اختياري)' },
        endDate: { type: 'string', description: 'تاريخ النهاية YYYY-MM-DD (اختياري)' },
        status: { type: 'string', enum: ['draft', 'posted', 'cancelled'], description: 'تصفية حسب الحالة (اختياري)' },
      },
    },
    execute: async (args, ctx) => {
      const { from, to } = dateRange(args.startDate as string | undefined, args.endDate as string | undefined);
      
      const status = typeof args.status === 'string' && args.status ? args.status : undefined;

      let sql = `
        SELECT t.id, t.date, t.reference, t.description, t.total_amount, t.status,
               t.created_at, u.full_name AS created_by_name
        FROM transactions t
        LEFT JOIN users u ON t.created_by = u.id
        WHERE t.company_id = $1::uuid AND t.date::date BETWEEN $2 AND $3
      `;
      const params: unknown[] = [ctx.companyId, from, to];
      if (status) { params.push(status); sql += ` AND t.status = $${params.length}`; }
      sql += ' ORDER BY t.date ASC, t.created_at ASC LIMIT 200';

      const res = await guardedQuery(sql, params);
      if (!res.success) return { error: res.error || 'فشل جلب سجل القيود' };
      const rows = res.rows || [];

      // Fetch entries for all transactions
      const txIds = rows.map((r: Record<string, unknown>) => r.id).filter(Boolean);
      let entries: Record<string, unknown>[] = [];
      if (txIds.length > 0) {
        // Defense-in-depth: the ids come from a company-scoped query, but the
        // golden rule still applies — every statement filters company_id.
        const placeholders = txIds.map((_, i) => `$${i + 1}::uuid`).join(',');
        const eRes = await guardedQuery(
          `SELECT je.transaction_id, a.code AS account_code, a.name_ar AS account_name,
                  je.debit, je.credit
           FROM journal_entries je
           LEFT JOIN accounts a ON je.account_id = a.id
           WHERE je.company_id = $${txIds.length + 1}::uuid
             AND je.transaction_id IN (${placeholders})
           ORDER BY je.transaction_id`,
          [...txIds, ctx.companyId]
        );
        if (eRes.success) entries = eRes.rows || [];
      }
      const entryMap = new Map<string, { code: string; name: string; debit: number; credit: number }[]>();
      for (const e of entries) {
        const tid = String(e.transaction_id || '');
        if (!tid) continue;
        const list = entryMap.get(tid) || [];
        list.push({
          code: String(e.account_code || ''), name: String(e.account_name || ''),
          debit: num(e.debit), credit: num(e.credit),
        });
        entryMap.set(tid, list);
      }

      const transactions = rows.map((r: Record<string, unknown>) => ({
        id: r.id, date: r.date, reference: r.reference, description: r.description,
        totalAmount: num(r.total_amount), status: r.status,
        createdBy: r.created_by_name || '',
        entries: entryMap.get(String(r.id || '')) || [],
      }));

      return {
        period: { from, to },
        count: transactions.length,
        totalAmount: Math.round(transactions.reduce((s, t) => s + t.totalAmount, 0) * 100) / 100,
        transactions,
      };
    },
  },

  {
    name: 'accounting.cash_flow',
    labelAr: 'قائمة التدفقات النقدية',
    descriptionAr: 'يعرض التدفقات النقدية الفعلية لفترة من حركة حسابات النقدية/البنوك (111*) في القيود المرحّلة — وليس من إجمالي الفواتير الآجلة. يشمل المبيعات النقدية وسندات القبض والصرف والمصروفات المدفوعة.',
    permission: 'accounting.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        startDate: { type: 'string', description: 'تاريخ البداية YYYY-MM-DD (اختياري)' },
        endDate: { type: 'string', description: 'تاريخ النهاية YYYY-MM-DD (اختياري)' },
      },
    },
    execute: async (args, ctx) => {
      const { from, to } = dateRange(args.startDate as string | undefined, args.endDate as string | undefined);
      

      // REAL cash flow: movements on the cash/bank accounts (111*) in POSTED
      // journal entries. The old tool summed ACCRUAL invoice totals under a
      // "cash flow" label — an unpaid invoice is not cash — and double-counted
      // a purchase settled by a payment voucher. This matches the IAS-7 Cash
      // Flow page's opening/closing cash movement basis.
      const res = await guardedQuery(
        `SELECT COALESCE(SUM(je.debit), 0) AS inflow, COALESCE(SUM(je.credit), 0) AS outflow
           FROM journal_entries je
           JOIN transactions t ON t.id = je.transaction_id
           JOIN accounts a ON a.id = je.account_id
          WHERE je.company_id = $1::uuid AND t.status = 'posted'
            AND t.date::date BETWEEN $2 AND $3 AND a.code LIKE '111%'`,
        [ctx.companyId, from, to],
      );
      if (!res.success) return { error: res.error || 'فشل جلب الحركة النقدية' };
      const cashIn = num(res.rows?.[0]?.inflow || 0);
      const cashOut = num(res.rows?.[0]?.outflow || 0);
      return {
        period: { from, to },
        cashInflows: { total: Math.round(cashIn * 100) / 100 },
        cashOutflows: { total: Math.round(cashOut * 100) / 100 },
        netCashFlow: Math.round((cashIn - cashOut) * 100) / 100,
        basis: 'cash_accounts_111 (posted journal entries)',
      };
    },
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // المبيعات — Sales Reports
  // ═══════════════════════════════════════════════════════════════════════════
  {
    name: 'sales.revenue_analysis',
    labelAr: 'تحليل الإيرادات',
    descriptionAr: 'تحليل مفصل للإيرادات لفترة زمنية: إجمالي المبيعات، المدفوع، المستحق، أفضل العملاء، الاتجاه الشهري، توزيع العملات.',
    permission: 'sales.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        fromDate: { type: 'string', description: 'تاريخ البداية YYYY-MM-DD' },
        toDate: { type: 'string', description: 'تاريخ النهاية YYYY-MM-DD' },
      },
    },
    execute: async (args, ctx) => {
      const { from, to } = dateRange(args.fromDate as string | undefined, args.toDate as string | undefined);
      const data = await fetchInvoiceAnalysis(ctx.companyId, from, to);
      if (!data) return { error: 'فشل تحليل الإيرادات' };
      return data;
    },
  },

  {
    name: 'sales.customer_statement',
    labelAr: 'كشف حساب عميل',
    descriptionAr: 'يعرض كشف حساب مفصل لعميل معين: الفواتير، سندات القبض، والرصيد المستحق مع تفصيل الأعمار. — نطاق أوسع (أول 100 حركة + أعمار الديون)؛ للكشف المختصر الأخير استخدم sales.get_customer_statement.',
    permission: 'sales.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        customerId: { type: 'string', description: 'معرف العميل (مطلوب)' },
      },
    },
    execute: async (args, ctx) => {
      const customerId = typeof args.customerId === 'string' && args.customerId ? args.customerId : '';
      if (!customerId) return { error: 'معرف العميل مطلوب' };

      const [stmtRes, agingRes] = await Promise.all([
        salesApi.getCustomerStatement(customerId, ctx.companyId),
        salesApi.getCustomerArAging(ctx.companyId),
      ]);

      if (!stmtRes.success) return { error: stmtRes.error || 'فشل جلب كشف الحساب' };
      const stmt = stmtRes.data || [];

      const totalDebit = stmt.reduce((s, r) => s + num(r.debit), 0);
      const totalCredit = stmt.reduce((s, r) => s + num(r.credit), 0);

      const agingBuckets: { label: string; amount: number }[] = [];
      if (agingRes.success && agingRes.data) {
        // Aggregate buckets from all customers for the company
        for (const a of agingRes.data) {
          if (a.customerId === customerId) {
            for (const b of a.buckets) {
              agingBuckets.push({ label: b.period, amount: b.amount });
            }
          }
        }
      }

      return {
        customerId,
        statement: stmt.slice(0, 100).map(r => ({
          date: r.date,
          documentNumber: r.documentNumber,
          documentType: r.documentType,
          debit: num(r.debit),
          credit: num(r.credit),
          balance: num(r.balance),
        })),
        totalDebit: Math.round(totalDebit * 100) / 100,
        totalCredit: Math.round(totalCredit * 100) / 100,
        outstanding: Math.round((totalDebit - totalCredit) * 100) / 100,
        aging: agingBuckets,
      };
    },
  },

  {
    name: 'sales.vat_summary',
    labelAr: 'ملخص ضريبة القيمة المضافة',
    descriptionAr: 'يعرض ملخص ضريبة القيمة المضافة للفترة من أرجل القيود المرحّلة على حسابي ضريبة المخرجات والمدخلات (نفس تعريف tax.vat_return، صافي المرتجعات) — المسودات لا تدخل. للإقرار الرسمي لفترات مسجّلة استخدم tax.vat_return.',
    // P2 decision: VAT filing is accounting's job and this tool aggregates
    // BOTH sales output-VAT and purchase input-VAT — sales.view alone would
    // expose purchase-side aggregates. Gated accounting.view (documented
    // cross-module read, like diagnose.posting_blockers below).
    permission: 'accounting.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        startDate: { type: 'string', description: 'تاريخ البداية YYYY-MM-DD' },
        endDate: { type: 'string', description: 'تاريخ النهاية YYYY-MM-DD' },
      },
    },
    execute: async (args, ctx) => {
      const { from, to } = dateRange(args.startDate as string | undefined, args.endDate as string | undefined);

      // Phase-1 canonical VAT definition — identical to tax.vat_return
      // (computeVatReturn in modules/tax/engine): posted journal legs on
      // the default output/input VAT accounts, net of return reversals.
      // The old header-sum (status != 'cancelled') counted DRAFTS and
      // missed return netting, so the same question got two answers.
      const [outId, inId] = await Promise.all([
        getDefaultAccountId(ctx.companyId, 'default_vat_output'),
        getDefaultAccountId(ctx.companyId, 'default_vat_input'),
      ]);
      if (!outId || !inId) {
        return { error: 'حسابات الضريبة الافتراضية غير مُهيأة (default_vat_output/default_vat_input) — عيّنها من إعدادات الحسابات أو استخدم tax.vat_return بعد التهيئة' };
      }
      const legsRes = await guardedQuery(`
        SELECT je.account_id, COALESCE(SUM(je.credit), 0) AS cr, COALESCE(SUM(je.debit), 0) AS dr
          FROM journal_entries je
          JOIN transactions t ON t.id = je.transaction_id
         WHERE je.company_id = $1::uuid AND je.account_id IN ($2::uuid, $3::uuid)
           AND t.status = 'posted' AND t.date >= $4::date AND t.date <= $5::date
         GROUP BY je.account_id
      `, [ctx.companyId, outId, inId, from, to]);
      if (!legsRes.success) return { error: legsRes.error || 'فشل حساب ملخص الضريبة' };

      const legOf = (accountId: string) =>
        (legsRes.rows || []).find((r: Record<string, unknown>) => String(r.account_id) === String(accountId)) || {};
      const outRow = legOf(outId) as Record<string, unknown>;
      const inRow = legOf(inId) as Record<string, unknown>;
      const salesVat = Math.round(((num(outRow.cr) - num(outRow.dr))) * 100) / 100;
      const purchVat = Math.round(((num(inRow.dr) - num(inRow.cr))) * 100) / 100;

      return {
        period: { from, to },
        basis: 'posted journal legs on default VAT accounts (net of returns) — same definition as tax.vat_return',
        salesVat: {
          vatAmount: salesVat,
        },
        inputVat: {
          vatAmount: purchVat,
        },
        netVatPayable: Math.round((salesVat - purchVat) * 100) / 100,
      };
    },
  },

  {
    name: 'sales.invoice_register',
    labelAr: 'سجل فواتير المبيعات',
    descriptionAr: 'يعرض سجل تفصيلي لفواتير المبيعات مع إمكانية التصفية حسب الحالة أو العميل. يشمل بنود كل فاتورة. — للبنود التفصيلية استخدم sales.invoices_detailed، وللقائمة المختصرة sales.get_invoices.',
    permission: 'sales.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['draft', 'posted', 'paid', 'partially_paid', 'cancelled'], description: 'تصفية حسب الحالة' },
        limit: { type: 'number', description: 'عدد النتائج (افتراضي 20، أقصى 50)' },
      },
    },
    execute: async (args, ctx) => {
      const limit = Math.min(Math.max(num(args.limit) || 20, 1), 50);
      const status = typeof args.status === 'string' && args.status ? args.status : undefined;
      const res = await salesApi.getInvoicesPaginated(ctx.companyId, 1, limit, { status });
      if (!res.success || !res.data) return { error: res.error || 'فشل جلب الفواتير' };
      return {
        total: res.data.total,
        invoices: res.data.items.map(i => ({
          number: i.invoiceNumber, customer: i.customer?.name,
          date: i.date, total: i.totalAmount, paid: i.paidAmount,
          outstanding: (i.totalAmount || 0) - (i.paidAmount || 0),
          status: i.status, currency: i.currencyCode,
        })),
      };
    },
  },

  {
    name: 'sales.top_customers',
    labelAr: 'أفضل العملاء',
    descriptionAr: 'يعرض أفضل 10 عملاء حسب إجمالي المشتريات (الإيرادات) مع عدد الفواتير وآخر فاتورة.',
    permission: 'sales.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        fromDate: { type: 'string', description: 'تاريخ البداية YYYY-MM-DD' },
        toDate: { type: 'string', description: 'تاريخ النهاية YYYY-MM-DD' },
        limit: { type: 'number', description: 'عدد العملاء (افتراضي 10)' },
      },
    },
    execute: async (args, ctx) => {
      const { from, to } = dateRange(args.fromDate as string | undefined, args.toDate as string | undefined);
      const topN = Math.min(Math.max(num(args.limit) || 10, 1), 50);
      

      const res = await guardedQuery(`
        SELECT c.name, c.code, c.phone,
               COUNT(i.id)::int AS invoice_count,
               COALESCE(SUM(i.total_amount), 0) AS total_revenue,
               COALESCE(SUM(i.total_amount - i.paid_amount), 0) AS total_outstanding,
               MAX(i.date) AS last_invoice_date
        FROM customers c
        LEFT JOIN sales_invoices i ON c.id = i.customer_id AND i.company_id = c.company_id AND i.date BETWEEN $2 AND $3 AND i.status != 'cancelled'
        WHERE c.company_id = $1::uuid
        GROUP BY c.id, c.name, c.code, c.phone
        HAVING COUNT(i.id) > 0
        ORDER BY total_revenue DESC
        LIMIT $4
      `, [ctx.companyId, from, to, topN]);

      if (!res.success) return { error: res.error || 'فشل جلب العملاء' };
      const customers = (res.rows || []).map((r: Record<string, unknown>) => ({
        name: r.name, code: r.code, phone: r.phone,
        invoiceCount: num(r.invoice_count), revenue: Math.round(num(r.total_revenue) * 100) / 100,
        outstanding: Math.round(num(r.total_outstanding) * 100) / 100,
        lastInvoice: r.last_invoice_date,
      }));
      return { period: { from, to }, count: customers.length, customers };
    },
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // المشتريات — Purchases Reports
  // ═══════════════════════════════════════════════════════════════════════════
  {
    name: 'purchases.purchase_analysis',
    labelAr: 'تحليل المشتريات',
    descriptionAr: 'تحليل المشتريات لفترة زمنية: إجمالي المشتريات، عدد الفواتير، أفضل الموردين، التوزيع الشهري.',
    permission: 'purchases.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        fromDate: { type: 'string', description: 'تاريخ البداية YYYY-MM-DD' },
        toDate: { type: 'string', description: 'تاريخ النهاية YYYY-MM-DD' },
      },
    },
    execute: async (args, ctx) => {
      const { from, to } = dateRange(args.fromDate as string | undefined, args.toDate as string | undefined);
      

      const res = await guardedQuery(`
        SELECT
          i.id, i.invoice_number, i.date, i.total_amount, i.paid_amount, i.status,
          i.currency_code, i.base_currency_amount,
          s.name AS supplier_name, s.id AS supplier_id,
          COALESCE(i.total_amount, 0) - COALESCE(i.paid_amount, 0) AS outstanding
        FROM purchase_invoices i
        LEFT JOIN suppliers s ON i.supplier_id = s.id
        WHERE i.company_id = $1::uuid AND i.date BETWEEN $2 AND $3 AND i.status != 'cancelled'
        ORDER BY i.date DESC
      `, [ctx.companyId, from, to]);
      if (!res.success) return { error: res.error || 'فشل تحليل المشتريات' };
      const rows = res.rows || [];

      const totalPurchases = rows.reduce((s: number, r: Record<string, unknown>) => s + num(r.total_amount), 0);
      const totalPaid = rows.reduce((s: number, r: Record<string, unknown>) => s + num(r.paid_amount), 0);
      const count = rows.length;

      // Top suppliers
      const supMap = new Map<string, { name: string; amount: number; count: number }>();
      for (const r of rows) {
        const sid = String(r.supplier_id || '');
        if (!sid) continue;
        const e = supMap.get(sid) || { name: String(r.supplier_name || ''), amount: 0, count: 0 };
        e.amount += num(r.total_amount); e.count += 1;
        supMap.set(sid, e);
      }
      const topSuppliers = Array.from(supMap.entries()).map(([, d]) => d).sort((a, b) => b.amount - a.amount).slice(0, 10);

      return {
        period: { from, to }, count,
        totalPurchases: Math.round(totalPurchases * 100) / 100,
        totalPaid: Math.round(totalPaid * 100) / 100,
        totalOutstanding: Math.round((totalPurchases - totalPaid) * 100) / 100,
        topSuppliers,
      };
    },
  },

  {
    name: 'purchases.supplier_statement',
    labelAr: 'كشف حساب مورد',
    descriptionAr: 'يعرض كشف حساب مورد مع تفصيل الأعمار (0-30، 31-60، 61-90، +90 يوم).',
    permission: 'purchases.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        supplierId: { type: 'string', description: 'معرف المورد (مطلوب)' },
      },
    },
    execute: async (args, ctx) => {
      const supplierId = typeof args.supplierId === 'string' && args.supplierId ? args.supplierId : '';
      if (!supplierId) return { error: 'معرف المورد مطلوب' };

      const [stmtRes, agingRes] = await Promise.all([
        purchasesApi.getSupplierStatement(supplierId, ctx.companyId),
        purchasesApi.getApAging(supplierId, ctx.companyId),
      ]);

      if (!stmtRes.success) return { error: stmtRes.error || 'فشل جلب كشف الحساب' };
      const stmt = stmtRes.data || [];

      // P2 fix: sum ALL row types (mirrors sales.customer_statement). The old
      // code filtered to invoice/payment only, so `outstanding` diverged from
      // the statement's own running balance whenever an opening balance or a
      // posted return existed (the unified statement starts with an OPENING
      // row per the Phase-72 rule).
      const totalDebit = stmt.reduce((s, r) => s + num(r.debit), 0);
      const totalCredit = stmt.reduce((s, r) => s + num(r.credit), 0);

      let agingBuckets: { label: string; amount: number }[] = [];
      if (agingRes.success && agingRes.data) {
        agingBuckets = agingRes.data.map(b => ({
          label: b.bucket,
          amount: num(b.amount),
        }));
      }

      return {
        supplierId,
        statement: stmt.slice(0, 100).map(r => ({
          date: r.date, documentNumber: r.documentNumber,
          type: r.type,
          description: r.description,
          debit: num(r.debit), credit: num(r.credit),
          balance: num(r.balance),
        })),
        totalDebit: Math.round(totalDebit * 100) / 100,
        totalCredit: Math.round(totalCredit * 100) / 100,
        outstanding: Math.round((totalDebit - totalCredit) * 100) / 100,
        aging: agingBuckets,
      };
    },
  },

  {
    name: 'purchases.purchase_register',
    labelAr: 'سجل فواتير المشتريات',
    descriptionAr: 'يعرض سجل تفصيلي لفواتير المشتريات مع التصفية حسب الحالة أو المورد.',
    permission: 'purchases.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['draft', 'posted', 'paid', 'partially_paid', 'cancelled'], description: 'تصفية حسب الحالة' },
        limit: { type: 'number', description: 'عدد النتائج (افتراضي 20)' },
      },
    },
    execute: async (args, ctx) => {
      const limit = Math.min(Math.max(num(args.limit) || 20, 1), 50);
      const status = typeof args.status === 'string' && args.status ? args.status : undefined;
      const res = await purchasesApi.getInvoicesPaginated(ctx.companyId, 1, limit, { status });
      if (!res.success || !res.data) return { error: res.error || 'فشل جلب الفواتير' };
      return {
        total: res.data.total,
        invoices: res.data.items.map(i => ({
          number: i.invoiceNumber, supplier: i.supplier?.name,
          date: i.date, total: i.totalAmount, paid: i.paidAmount,
          status: i.status,
        })),
      };
    },
  },

  {
    name: 'purchases.top_suppliers',
    labelAr: 'أفضل الموردين',
    descriptionAr: 'يعرض أفضل الموردين حسب إجمالي فواتير المشتريات.',
    permission: 'purchases.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        fromDate: { type: 'string', description: 'تاريخ البداية YYYY-MM-DD' },
        toDate: { type: 'string', description: 'تاريخ النهاية YYYY-MM-DD' },
        limit: { type: 'number', description: 'عدد الموردين (افتراضي 10)' },
      },
    },
    execute: async (args, ctx) => {
      const { from, to } = dateRange(args.fromDate as string | undefined, args.toDate as string | undefined);
      const topN = Math.min(Math.max(num(args.limit) || 10, 1), 50);
      

      const res = await guardedQuery(`
        SELECT s.name, s.code, s.phone,
               COUNT(i.id)::int AS invoice_count,
               COALESCE(SUM(i.total_amount), 0) AS total_purchases,
               COALESCE(SUM(i.total_amount - i.paid_amount), 0) AS total_outstanding
        FROM suppliers s
        LEFT JOIN purchase_invoices i ON s.id = i.supplier_id AND i.company_id = s.company_id AND i.date BETWEEN $2 AND $3 AND i.status != 'cancelled'
        WHERE s.company_id = $1::uuid
        GROUP BY s.id, s.name, s.code, s.phone
        HAVING COUNT(i.id) > 0
        ORDER BY total_purchases DESC
        LIMIT $4
      `, [ctx.companyId, from, to, topN]);

      if (!res.success) return { error: res.error || 'فشل جلب الموردين' };
      return {
        period: { from, to },
        suppliers: (res.rows || []).map((r: Record<string, unknown>) => ({
          name: r.name, code: r.code,
          invoiceCount: num(r.invoice_count),
          totalPurchases: Math.round(num(r.total_purchases) * 100) / 100,
          outstanding: Math.round(num(r.total_outstanding) * 100) / 100,
        })),
      };
    },
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // المخزون — Inventory Reports
  // ═══════════════════════════════════════════════════════════════════════════
  {
    name: 'inventory.stock_valuation',
    labelAr: 'تقييم المخزون',
    descriptionAr: 'يعرض تقييم المخزون: إجمالي قيمة المخزون، عدد المنتجات، القيمة حسب التصنيف، المنتجات الأعلى قيمة.',
    permission: 'inventory.view',
    dangerLevel: 'read',
    parameters: EMPTY_PARAMS,
    execute: async (_args, ctx) => {
      

      const res = await guardedQuery(`
        SELECT
          p.id, p.name_ar, p.code, p.sku, p.cost_price, p.sale_price,
          p.unit, p.barcode,
          COALESCE(s.quantity, 0) AS quantity,
          COALESCE(s.quantity, 0) * COALESCE(p.cost_price, 0) AS stock_value
        FROM products p
        LEFT JOIN stock s ON p.id = s.product_id AND s.company_id = p.company_id
        WHERE p.company_id = $1::uuid
        ORDER BY stock_value DESC
        LIMIT 100
      `, [ctx.companyId]);

      if (!res.success) return { error: res.error || 'فشل جلب تقييم المخزون' };
      // Totals must cover the WHOLE company, not the top-100 display window.
      // The old code reduced the LIMIT-100 rows and presented them as company
      // totals — a silently wrong valuation for any catalogue over 100 items.
      const agg = await guardedQuery(
        `SELECT
           COALESCE(SUM(COALESCE(s.quantity, 0) * COALESCE(p.cost_price, 0)), 0) AS total_value,
           COALESCE(SUM(COALESCE(s.quantity, 0)), 0) AS total_qty,
           COUNT(DISTINCT p.id)::int AS product_count
         FROM products p
         LEFT JOIN stock s ON p.id = s.product_id AND s.company_id = p.company_id
         WHERE p.company_id = $1::uuid`,
        [ctx.companyId],
      );
      if (!agg.success) return { error: agg.error || 'فشل تجميع تقييم المخزون' };
      const rows = res.rows || [];
      const a = (agg.rows?.[0] || {}) as Record<string, unknown>;

      return {
        totalValue: Math.round(num(a.total_value) * 100) / 100,
        totalQuantity: Math.round(num(a.total_qty) * 100) / 100,
        productCount: num(a.product_count),
        listedProducts: rows.length,
        hasMore: num(a.product_count) > rows.length,
        products: rows.slice(0, 50).map((r: Record<string, unknown>) => ({
          name: r.name_ar, code: r.code, sku: r.sku,
          costPrice: num(r.cost_price), salePrice: num(r.sale_price),
          quantity: num(r.quantity), stockValue: Math.round(num(r.stock_value) * 100) / 100,
        })),
      };
    },
  },

  {
    name: 'inventory.stock_movement_report',
    labelAr: 'تقرير حركة المخزون',
    descriptionAr: 'يعرض حركة المخزون لفترة: الإدخالات، الإخراجات، التسويات، والتحويلات مع تحليل شهري.',
    permission: 'inventory.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        fromDate: { type: 'string', description: 'تاريخ البداية YYYY-MM-DD' },
        toDate: { type: 'string', description: 'تاريخ النهاية YYYY-MM-DD' },
      },
    },
    execute: async (args, ctx) => {
      const { from, to } = dateRange(args.fromDate as string | undefined, args.toDate as string | undefined);
      

      const res = await guardedQuery(`
        SELECT sm.id, sm.type, sm.quantity, sm.created_at,
               p.name_ar AS product_name, p.code AS product_code,
               w.name AS warehouse_name
        FROM stock_movements sm
        LEFT JOIN products p ON sm.product_id = p.id
        LEFT JOIN warehouses w ON sm.warehouse_id = w.id
        WHERE sm.company_id = $1::uuid AND sm.created_at::date BETWEEN $2 AND $3
        ORDER BY sm.created_at DESC
        LIMIT 200
      `, [ctx.companyId, from, to]);

      if (!res.success) return { error: res.error || 'فشل جلب حركة المخزون' };
      const rows = res.rows || [];

      // Aggregates over the WHOLE period (the list above is a 200-row page).
      const agg = await guardedQuery(
        `SELECT type,
                COUNT(*)::int AS cnt,
                COALESCE(SUM(CASE WHEN type IN ('in', 'adjustment_in', 'adjustment')
                                  THEN quantity ELSE -quantity END), 0) AS qty
           FROM stock_movements
          WHERE company_id = $1::uuid AND created_at::date BETWEEN $2 AND $3
          GROUP BY type`,
        [ctx.companyId, from, to],
      );
      if (!agg.success) return { error: agg.error || 'فشل تجميع حركة المخزون' };
      const aggRows = (agg.rows || []) as Array<Record<string, unknown>>;
      const totalMovements = aggRows.reduce((s, r) => s + num(r.cnt), 0);

      return {
        period: { from, to },
        totalMovements,
        listedMovements: rows.length,
        byType: aggRows.map((r) => ({
          type: String(r.type || 'unknown'),
          count: num(r.cnt),
          totalQuantity: Math.round(num(r.qty) * 100) / 100,
          percentage: pct(num(r.cnt), totalMovements),
        })),
        movements: rows.slice(0, 100).map((r: Record<string, unknown>) => ({
          date: r.created_at, type: r.type,
          product: r.product_name, code: r.product_code,
          warehouse: r.warehouse_name, quantity: num(r.quantity),
        })),
      };
    },
  },

  {
    name: 'inventory.low_stock_alert',
    labelAr: 'تنبيه المخزون المنخفض',
    descriptionAr: 'يعرض المنتجات التي انخفض مخزونها عن الحد الأدنى مع تصنيف الحالة: حرج، منخفض، وفائض.',
    permission: 'inventory.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        criticalOnly: { type: 'boolean', description: 'إظهار الحرج فقط (اختياري)' },
      },
    },
    execute: async (args, ctx) => {
      
      const criticalOnly = args.criticalOnly === true;

      const res = await guardedQuery(`
        SELECT p.name_ar, p.code, p.sku, p.sale_price, p.cost_price,
               s.quantity, s.min_stock_alert, w.name AS warehouse_name
        FROM stock s
        JOIN products p ON s.product_id = p.id
        LEFT JOIN warehouses w ON s.warehouse_id = w.id
        WHERE s.company_id = $1::uuid AND s.quantity <= s.min_stock_alert
        ORDER BY (s.quantity::float / NULLIF(s.min_stock_alert, 0)) ASC
      `, [ctx.companyId]);

      if (!res.success) return { error: res.error || 'فشل جلب التنبيهات' };
      const rows = res.rows || [];

      let items = rows.map((r: Record<string, unknown>) => {
        const qty = num(r.quantity);
        const min = num(r.min_stock_alert);
        return {
          name: r.name_ar, code: r.code, sku: r.sku,
          warehouse: r.warehouse_name || '',
          quantity: qty, minStockAlert: min,
          ratio: min > 0 ? Math.round((qty / min) * 100) : 0,
          status: qty === 0 ? 'critical' : qty <= min * 0.5 ? 'critical' : 'low',
        };
      });

      if (criticalOnly) items = items.filter(i => i.status === 'critical');

      const critical = items.filter(i => i.status === 'critical').length;
      const low = items.filter(i => i.status === 'low').length;

      return {
        total: items.length, critical, low,
        items: items.slice(0, 50),
      };
    },
  },

  {
    name: 'inventory.product_ledger',
    labelAr: 'كشف حركة منتج',
    descriptionAr: 'يعرض كشف حركة كامل لمنتج معين: الإدخالات، الإخراجات، والرصيد الجاري.',
    permission: 'inventory.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        productId: { type: 'string', description: 'معرف المنتج (مطلوب)' },
        fromDate: { type: 'string', description: 'تاريخ البداية YYYY-MM-DD' },
        toDate: { type: 'string', description: 'تاريخ النهاية YYYY-MM-DD' },
      },
    },
    execute: async (args, ctx) => {
      const productId = typeof args.productId === 'string' && args.productId ? args.productId : '';
      if (!productId) return { error: 'معرف المنتج مطلوب' };
      const { from, to } = dateRange(args.fromDate as string | undefined, args.toDate as string | undefined);

      
      const res = await guardedQuery(`
        SELECT sm.type, sm.quantity, sm.created_at,
               w.name AS warehouse_name,
               p.name_ar AS product_name, p.code AS product_code
        FROM stock_movements sm
        LEFT JOIN warehouses w ON sm.warehouse_id = w.id
        JOIN products p ON sm.product_id = p.id
        WHERE sm.company_id = $1::uuid AND sm.product_id = $2::uuid AND sm.created_at::date BETWEEN $3 AND $4
        ORDER BY sm.created_at ASC
      `, [ctx.companyId, productId, from, to]);

      if (!res.success) return { error: res.error || 'فشل جلب حركة المنتج' };
      const rows = res.rows || [];

      let runningQty = 0;
      const movements = rows.map((r: Record<string, unknown>) => {
        // P1 fix: signed adjustment directions (adjustment_in/out) settle by
        // SIGN — the legacy bare 'adjustment' rows (ABS quantity, no side)
        // stay +qty for backward compatibility.
        const t = String(r.type || '');
        const qty = t === 'in' || t === 'adjustment_in' || t === 'adjustment' ? num(r.quantity) : -num(r.quantity);
        runningQty += qty;
        return {
          date: r.created_at, type: r.type,
          warehouse: r.warehouse_name || '',
          quantityChange: qty, runningBalance: Math.round(runningQty * 100) / 100,
        };
      });

      return {
        productName: rows.length > 0 ? rows[0].product_name : '',
        productCode: rows.length > 0 ? rows[0].product_code : '',
        period: { from, to },
        totalMovements: movements.length,
        currentBalance: movements.length > 0 ? movements[movements.length - 1].runningBalance : 0,
        movements: movements.slice(0, 200),
      };
    },
  },

  {
    name: 'inventory.inventory_analysis',
    labelAr: 'تحليل المخزون الشامل',
    descriptionAr: 'تحليل شامل للمخزون: قيمة المخزون، عدد المنتجات، المنتجات منخفضة المخزون، توزيع المستودعات، وأفضل المنتجات.',
    permission: 'inventory.view',
    dangerLevel: 'read',
    parameters: EMPTY_PARAMS,
    execute: async (_args, ctx) => {
      

      const [kpiRes, warehouseRes, countRes, prodRes, catRes] = await Promise.all([
        inventoryApi.getInventoryKpis(ctx.companyId),
        guardedQuery(`SELECT COUNT(*)::int AS count FROM warehouses WHERE company_id = $1::uuid`, [ctx.companyId]),
        // Separate COUNT — the product list below is a TOP-20 display window.
        guardedQuery(`SELECT COUNT(*)::int AS count FROM products WHERE company_id = $1::uuid`, [ctx.companyId]),
        guardedQuery(`
          SELECT p.name_ar, p.code, p.sale_price, p.cost_price,
                 COALESCE(s.quantity, 0) AS qty,
                 COALESCE(s.quantity, 0) * COALESCE(p.cost_price, 0) AS value
          FROM products p
          LEFT JOIN stock s ON p.id = s.product_id AND s.company_id = p.company_id
          WHERE p.company_id = $1::uuid
          ORDER BY value DESC LIMIT 20
        `, [ctx.companyId]),
        guardedQuery(`
          SELECT pc.name AS category,
                 COUNT(ppc.product_id)::int AS product_count
          FROM product_categories pc
          LEFT JOIN product_product_categories ppc ON pc.id = ppc.category_id
          WHERE pc.company_id = $1::uuid
          GROUP BY pc.id, pc.name
          ORDER BY product_count DESC
        `, [ctx.companyId]),
      ]);

      const kpi = kpiRes.data;
      return {
        stockValue: kpi ? Math.round(kpi.stockValue * 100) / 100 : 0,
        lowStockItems: kpi?.lowStockItems || 0,
        warehouseCount: num(warehouseRes.rows?.[0]?.count || 0),
        productCount: num(countRes.rows?.[0]?.count || 0),
        topProducts: (prodRes.rows || []).slice(0, 10).map((r: Record<string, unknown>) => ({
          name: r.name_ar, code: r.code, qty: num(r.qty), value: Math.round(num(r.value) * 100) / 100,
        })),
        categoryDistribution: (catRes.rows || []).map((r: Record<string, unknown>) => ({
          category: r.category, count: num(r.product_count),
        })),
      };
    },
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // التصنيع — Manufacturing Reports
  // ═══════════════════════════════════════════════════════════════════════════
  {
    name: 'manufacturing.production_cost',
    labelAr: 'تكاليف الإنتاج',
    descriptionAr: 'يعرض تحليل تكاليف الإنتاج: إجمالي التكاليف، التكاليف المخططة مقابل الفعلية، أوامر التشغيل حسب الحالة.',
    permission: 'manufacturing.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        fromDate: { type: 'string', description: 'تاريخ البداية YYYY-MM-DD' },
        toDate: { type: 'string', description: 'تاريخ النهاية YYYY-MM-DD' },
      },
    },
    execute: async (args, ctx) => {
      const { from, to } = dateRange(args.fromDate as string | undefined, args.toDate as string | undefined);
      

      const [kpiRes, costsRes] = await Promise.all([
        manufacturingApi.getManufacturingKpis(ctx.companyId),
        guardedQuery(`
          SELECT wo.id, wo.order_number, wo.status, wo.quantity, wo.produced_quantity, wo.total_cost,
                 p.name_ar AS product_name, wo.created_at
          FROM work_orders wo
          LEFT JOIN products p ON wo.product_id = p.id
          WHERE wo.company_id = $1::uuid AND wo.created_at::date BETWEEN $2 AND $3
          ORDER BY wo.created_at DESC
          LIMIT 100
        `, [ctx.companyId, from, to]),
      ]);

      const orders = (costsRes.rows || []).map((r: Record<string, unknown>) => ({
        orderNumber: r.order_number, productName: r.product_name,
        status: r.status, plannedQty: num(r.quantity),
        producedQty: num(r.produced_quantity), totalCost: num(r.total_cost),
        date: r.created_at,
      }));

      const totalCost = orders.reduce((s, o) => s + o.totalCost, 0);
      const avgCostPerOrder = orders.length > 0 ? totalCost / orders.length : 0;

      return {
        period: { from, to },
        kpis: kpiRes.data ? {
          totalWorkOrders: kpiRes.data.totalWorkOrders,
          activeOrders: kpiRes.data.activeOrders,
          completedOrders: kpiRes.data.completedOrders,
          totalProductionCost: Math.round(kpiRes.data.totalProductionCost * 100) / 100,
        } : undefined,
        orderCount: orders.length,
        totalCost: Math.round(totalCost * 100) / 100,
        avgCostPerOrder: Math.round(avgCostPerOrder * 100) / 100,
        orders: orders.slice(0, 50),
      };
    },
  },

  {
    name: 'manufacturing.variance_analysis',
    labelAr: 'تحليل الفروقات',
    descriptionAr: 'يحلل الفروقات بين الكميات والتكاليف المخططة والفعلية في أوامر التشغيل.',
    permission: 'manufacturing.view',
    dangerLevel: 'read',
    parameters: EMPTY_PARAMS,
    execute: async (_args, ctx) => {
      

      const res = await guardedQuery(`
        SELECT wo.id, wo.order_number, wo.quantity, wo.produced_quantity, wo.total_cost,
               p.name_ar AS product_name,
               -- P1 fix: actual_* DEFAULT '0' means "fall back to planned"
               -- (Phase-71 contract — actuals are pinned only at completion).
               -- Reading raw 0 as consumed-zero fabricated huge negative
               -- variances for every in_progress order.
               COALESCE(NULLIF(wc.actual_quantity, 0), wc.planned_quantity, 0) AS actual_qty,
               COALESCE(wc.planned_quantity, 0) AS planned_qty_line,
               COALESCE(NULLIF(wc.actual_unit_cost, 0), wc.unit_cost, 0) AS unit_cost,
               (COALESCE(NULLIF(wc.actual_quantity, 0), wc.planned_quantity, 0) - COALESCE(wc.planned_quantity, 0)) AS qty_variance,
               (COALESCE(NULLIF(wc.actual_quantity, 0), wc.planned_quantity, 0) * COALESCE(NULLIF(wc.actual_unit_cost, 0), wc.unit_cost, 0))
               - (COALESCE(wc.planned_quantity, 0) * COALESCE(wc.unit_cost, 0)) AS cost_variance
        FROM work_orders wo
        LEFT JOIN products p ON wo.product_id = p.id
        LEFT JOIN work_order_consumptions wc ON wo.id = wc.work_order_id
        WHERE wo.company_id = $1::uuid AND wo.status IN ('in_progress', 'completed')
        ORDER BY wo.created_at DESC
        LIMIT 100
      `, [ctx.companyId]);

      if (!res.success) return { error: res.error || 'فشل تحليل الفروقات' };
      const rows = res.rows || [];

      const lineVariances = rows
        .filter((r: Record<string, unknown>) => r.qty_variance !== undefined)
        .map((r: Record<string, unknown>) => ({
          orderNumber: r.order_number, productName: r.product_name,
          plannedQty: num(r.planned_qty_line), actualQty: num(r.actual_qty),
          qtyVariance: num(r.qty_variance), qtyVariancePct: pct(num(r.qty_variance), num(r.planned_qty_line) || 1),
          unitCost: num(r.unit_cost),
          costVariance: Math.round(num(r.cost_variance) * 100) / 100,
        }));

      return {
        totalOrders: new Set(rows.map((r: Record<string, unknown>) => r.id)).size,
        lineVarianceCount: lineVariances.length,
        totalCostVariance: Math.round(lineVariances.reduce((s, l) => s + l.costVariance, 0) * 100) / 100,
        lines: lineVariances.slice(0, 50),
      };
    },
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // الموارد البشرية — HR Reports
  // ═══════════════════════════════════════════════════════════════════════════
  {
    name: 'hr.payroll_report',
    labelAr: 'تقرير الرواتب',
    descriptionAr: 'يعرض تقرير الرواتب لفترة: إجمالي الرواتب، عدد الموظفين، تفاصيل مسيرات الرواتب.',
    permission: 'hr.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        month: { type: 'number', description: 'الشهر (1-12، اختياري — افتراضياً الشهر الحالي)' },
        year: { type: 'number', description: 'السنة (اختياري — افتراضياً السنة الحالية)' },
      },
    },
    execute: async (args, ctx) => {
      const now = new Date();
      const month = num(args.month) || (now.getMonth() + 1);
      const year = num(args.year) || now.getFullYear();

      // P2 fix: the old code fetched the newest 50 runs via the paginated
      // API (no month/year filter exists) then filtered CLIENT-side — a
      // company with >50 runs silently lost older months (count: 0,
      // totalAmount: 0 for any month pushed out of the window). Month/year
      // are now pushed into SQL with a server-side aggregate.
      const [det, agg] = await Promise.all([
        guardedQuery(
          `SELECT pr.status, pr.total_amount,
                  (SELECT COUNT(*)::int FROM payroll_lines pl WHERE pl.payroll_run_id = pr.id) AS employee_count
           FROM payroll_runs pr
           WHERE pr.company_id = $1::uuid AND pr.month = $2 AND pr.year = $3
           ORDER BY pr.created_at DESC LIMIT 50`,
          [ctx.companyId, month, year]
        ),
        guardedQuery(
          `SELECT COALESCE(SUM(total_amount), 0) AS total, COUNT(*)::int AS cnt
           FROM payroll_runs WHERE company_id = $1::uuid AND month = $2 AND year = $3`,
          [ctx.companyId, month, year]
        ),
      ]);
      if (!det.success) return { error: det.error || 'فشل جلب مسيرات الرواتب' };

      const rows = (det.rows || []) as Array<Record<string, unknown>>;
      const a = (agg.rows?.[0] || {}) as Record<string, unknown>;
      return {
        month, year,
        count: num(a.cnt),
        totalAmount: Math.round(num(a.total) * 100) / 100,
        runs: rows.map((r) => ({
          status: r.status, totalAmount: num(r.total_amount),
          employeeCount: num(r.employee_count),
        })),
      };
    },
  },

  {
    name: 'hr.attendance_report',
    labelAr: 'تقرير الحضور والانصراف',
    descriptionAr: 'يعرض تقرير الحضور ليوم محدد: عدد الحاضرين، الغائبين، المتأخرين.',
    permission: 'hr.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        date: { type: 'string', description: 'التاريخ YYYY-MM-DD (اختياري — افتراضياً اليوم)' },
      },
    },
    execute: async (args, ctx) => {
      const dateStr = typeof args.date === 'string' && args.date ? args.date : localToday();
      // Parse locally (no UTC shift): new Date('YYYY-MM-DD') is UTC midnight
      // and reads the wrong month/year in western timezones.
      const parts = localDateParts(dateStr);
      if (!parts) return { error: 'صيغة التاريخ غير صحيحة — استخدم YYYY-MM-DD' };
      const { month, year } = parts;

      const res = await hrApi.getAttendance(ctx.companyId, month, year);
      if (!res.success || !res.data) return { error: res.error || 'فشل جلب تقرير الحضور' };

      const dayRecords = res.data.filter(a => a.date === dateStr);
      const present = dayRecords.filter(a => a.status === 'present').length;
      const late = dayRecords.filter(a => a.status === 'late').length;
      const absent = dayRecords.filter(a => a.status === 'absent').length;
      const onLeave = dayRecords.filter(a => a.status === 'on_leave').length;

      // Get total employees from KPIs
      const kpiRes = await hrApi.getHrKpis(ctx.companyId);
      const totalEmployees = kpiRes.data?.totalEmployees || dayRecords.length;

      return {
        date: dateStr,
        present, late, absent, onLeave,
        total: totalEmployees,
        recorded: dayRecords.length,
        attendanceRate: pct(present + late, totalEmployees),
      };
    },
  },

  {
    name: 'hr.leaves_report',
    labelAr: 'تقرير الإجازات',
    descriptionAr: 'يعرض ملخص الإجازات: الإجازات المعتمدة، المعلقة، المرفوضة حسب الفترة.',
    permission: 'hr.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        fromDate: { type: 'string', description: 'تاريخ البداية YYYY-MM-DD' },
        toDate: { type: 'string', description: 'تاريخ النهاية YYYY-MM-DD' },
      },
    },
    execute: async (args, ctx) => {
      const { from, to } = dateRange(args.fromDate as string | undefined, args.toDate as string | undefined);
      

      const res = await guardedQuery(`
        SELECT l.status, COUNT(*)::int AS count, COALESCE(SUM(l.days), 0) AS total_days
        FROM leaves l
        WHERE l.company_id = $1::uuid
          -- P3 fix: attribute by LEAVE PERIOD overlap, not filing date. The
          -- old created_at filter missed leaves filed earlier for this
          -- period (and counted leaves filed now for a future vacation).
          AND l.start_date <= $3 AND l.end_date >= $2
        GROUP BY l.status
      `, [ctx.companyId, from, to]);

      if (!res.success) return { error: res.error || 'فشل جلب الإجازات' };
      const rows = res.rows || [];

      return {
        period: { from, to },
        totalRequests: rows.reduce((s: number, r: Record<string, unknown>) => s + num(r.count), 0),
        approved: num(rows.find((r: Record<string, unknown>) => r.status === 'approved')?.count || 0),
        pending: num(rows.find((r: Record<string, unknown>) => r.status === 'pending')?.count || 0),
        rejected: num(rows.find((r: Record<string, unknown>) => r.status === 'rejected')?.count || 0),
        totalDays: Math.round(rows.reduce((s: number, r: Record<string, unknown>) => s + num(r.total_days), 0) * 100) / 100,
        breakdown: rows.map((r: Record<string, unknown>) => ({ status: r.status, count: num(r.count), totalDays: num(r.total_days) })),
      };
    },
  },

  {
    name: 'hr.employees_report',
    labelAr: 'تقرير الموظفين',
    descriptionAr: 'يعرض تقرير شامل عن الموظفين: إجمالي الموظفين، النشطين، حسب الأقسام مع ملخص الرواتب.',
    permission: 'hr.view',
    dangerLevel: 'read',
    parameters: EMPTY_PARAMS,
    execute: async (_args, ctx) => {
      // P2 fix: the old code averaged base_salary over the newest 200
      // employees client-side — silently wrong past 200 staff. AVG + GROUP
      // BY now run in SQL (mirrors crm.rep_performance); the paginated API
      // is only used for the active-count sample below when KPIs are down.
      const [agg, dept, hrKpiRes] = await Promise.all([
        guardedQuery(
          `SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE is_active IS NOT FALSE)::int AS active,
                  COALESCE(AVG(base_salary), 0) AS avg_salary
           FROM employees WHERE company_id = $1::uuid`,
          [ctx.companyId]
        ),
        guardedQuery(
          `SELECT COALESCE(d.name, e.department_id::text, 'بدون قسم') AS dept_name, COUNT(*)::int AS cnt
           FROM employees e LEFT JOIN departments d ON d.id = e.department_id
           WHERE e.company_id = $1::uuid GROUP BY dept_name ORDER BY cnt DESC`,
          [ctx.companyId]
        ),
        hrApi.getHrKpis(ctx.companyId),
      ]);
      if (!agg.success) return { error: agg.error || 'فشل جلب تقرير الموظفين' };

      const a = (agg.rows?.[0] || {}) as Record<string, unknown>;
      const departments = ((dept.rows || []) as Array<Record<string, unknown>>).map((r) => ({
        name: String(r.dept_name || 'بدون قسم'),
        count: num(r.cnt),
      }));
      const hrKpi = hrKpiRes.data;

      return {
        totalEmployees: hrKpi?.totalEmployees ?? num(a.total),
        activeEmployees: num(a.active),
        departments,
        averageBaseSalary: Math.round(num(a.avg_salary) * 100) / 100,
      };
    },
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // علاقات العملاء — CRM Reports
  // ═══════════════════════════════════════════════════════════════════════════
  {
    name: 'crm.lead_conversion',
    labelAr: 'تحويل العملاء المحتملين',
    descriptionAr: 'يعرض تحليل تحويل العملاء المحتملين: مراحل التحويل، معدل التحويل، حسب المصدر.',
    permission: 'crm.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        fromDate: { type: 'string', description: 'تاريخ البداية YYYY-MM-DD' },
        toDate: { type: 'string', description: 'تاريخ النهاية YYYY-MM-DD' },
      },
    },
    execute: async (args, ctx) => {
      const { from, to } = dateRange(args.fromDate as string | undefined, args.toDate as string | undefined);
      

      const res = await guardedQuery(`
        SELECT l.status, l.source, COUNT(*)::int AS count
        FROM leads l
        WHERE l.company_id = $1::uuid AND l.created_at::date BETWEEN $2 AND $3
        GROUP BY l.status, l.source
      `, [ctx.companyId, from, to]);

      if (!res.success) return { error: res.error || 'فشل جلب التحويلات' };
      const rows = res.rows || [];

      const totalLeads = rows.reduce((s: number, r: Record<string, unknown>) => s + num(r.count), 0);
      const converted = rows.filter((r: Record<string, unknown>) => r.status === 'converted').reduce((s: number, r: Record<string, unknown>) => s + num(r.count), 0);
      const lost = rows.filter((r: Record<string, unknown>) => r.status === 'lost').reduce((s: number, r: Record<string, unknown>) => s + num(r.count), 0);

      // Source breakdown
      const srcMap = new Map<string, number>();
      for (const r of rows) {
        const src = String((r as Record<string, unknown>).source || 'other');
        srcMap.set(src, (srcMap.get(src) || 0) + num(r.count));
      }

      return {
        period: { from, to },
        totalLeads, converted, lost,
        conversionRate: pct(converted, totalLeads),
        lossRate: pct(lost, totalLeads),
        bySource: Array.from(srcMap.entries()).map(([source, count]) => ({ source, count, percentage: pct(count, totalLeads) })),
        byStatus: rows
          .filter((r, i, a) => a.findIndex((x: Record<string, unknown>) => String(x.status) === String(r.status)) === i)
          .map((r: Record<string, unknown>) => ({
            status: r.status,
            count: rows.filter((x: Record<string, unknown>) => String(x.status) === String(r.status)).reduce((s: number, x: Record<string, unknown>) => s + num(x.count), 0),
          })),
      };
    },
  },

  {
    name: 'crm.opportunity_pipeline',
    labelAr: 'مسار الفرص',
    descriptionAr: 'يعرض تحليل مسار الفرص البيعية: الفرص حسب المرحلة، القيمة المتوقعة، القيمة الموزونة.',
    permission: 'crm.view',
    dangerLevel: 'read',
    parameters: EMPTY_PARAMS,
    execute: async (_args, ctx) => {
      

      const res = await guardedQuery(`
        SELECT o.stage, o.probability, o.value,
               c.name AS customer_name,
               u.full_name AS assigned_name
        FROM opportunities o
        LEFT JOIN customers c ON o.customer_id = c.id
        LEFT JOIN users u ON o.assigned_to = u.id
        WHERE o.company_id = $1::uuid AND o.stage NOT IN ('won', 'lost')
        ORDER BY o.created_at DESC
      `, [ctx.companyId]);

      if (!res.success) return { error: res.error || 'فشل جلب مسار الفرص' };
      const rows = res.rows || [];

      const stageMap = new Map<string, { count: number; totalValue: number; weightedValue: number }>();
      for (const r of rows) {
        const stage = String(r.stage || 'new');
        const entry = stageMap.get(stage) || { count: 0, totalValue: 0, weightedValue: 0 };
        entry.count += 1;
        const val = num(r.value);
        entry.totalValue += val;
        entry.weightedValue += val * (num(r.probability) / 100);
        stageMap.set(stage, entry);
      }

      return {
        totalOpportunities: rows.length,
        pipelineValue: Math.round(Array.from(stageMap.values()).reduce((s, e) => s + e.totalValue, 0) * 100) / 100,
        weightedPipeline: Math.round(Array.from(stageMap.values()).reduce((s, e) => s + e.weightedValue, 0) * 100) / 100,
        stages: Array.from(stageMap.entries()).map(([stage, data]) => ({
          stage,
          count: data.count,
          totalValue: Math.round(data.totalValue * 100) / 100,
          weightedValue: Math.round(data.weightedValue * 100) / 100,
        })),
        opportunities: rows.slice(0, 50).map((r: Record<string, unknown>) => ({
          customer: r.customer_name, responsible: r.assigned_name,
          stage: r.stage, probability: num(r.probability), value: num(r.value),
          weighted: Math.round(num(r.value) * num(r.probability) / 100 * 100) / 100,
        })),
      };
    },
  },

  {
    name: 'crm.sales_funnel',
    labelAr: 'مسار المبيعات الكامل',
    descriptionAr: 'يعرض مسار المبيعات الكامل من العميل المحتمل إلى الفاتورة: مراحل التحويل، معدلات النجاح.',
    permission: 'crm.view',
    dangerLevel: 'read',
    parameters: EMPTY_PARAMS,
    execute: async (_args, ctx) => {
      

      const [leadsRes, oppsRes, invoicesRes] = await Promise.all([
        guardedQuery(`SELECT status, COUNT(*)::int AS count FROM leads WHERE company_id = $1::uuid GROUP BY status`, [ctx.companyId]),
        guardedQuery(`SELECT stage, COUNT(*)::int AS count, COALESCE(SUM(value), 0) AS total_value FROM opportunities WHERE company_id = $1::uuid GROUP BY stage`, [ctx.companyId]),
        // P3 fix: paid/partially_paid invoices are revenue too — the old
        // `status = 'posted'` filter dropped every settled invoice from the
        // funnel (the busier the business, the emptier its funnel looked).
        guardedQuery(`SELECT COUNT(*)::int AS count, COALESCE(SUM(total_amount), 0) AS total_revenue FROM sales_invoices WHERE company_id = $1::uuid AND status IN ('posted', 'partially_paid', 'paid')`, [ctx.companyId]),
      ]);

      const totalLeads = (leadsRes.rows || []).reduce((s: number, r: Record<string, unknown>) => s + num(r.count), 0);
      const convertedLeads = num((leadsRes.rows || []).find((r: Record<string, unknown>) => r.status === 'converted')?.count || 0);
      const wonOpps = num((oppsRes.rows || []).find((r: Record<string, unknown>) => r.stage === 'won')?.count || 0);
      const lostOpps = num((oppsRes.rows || []).find((r: Record<string, unknown>) => r.stage === 'lost')?.count || 0);
      const closedOpps = wonOpps + lostOpps;
      const totalOppValue = (oppsRes.rows || []).reduce((s: number, r: Record<string, unknown>) => s + num(r.total_value), 0);

      return {
        funnel: {
          leads: { count: totalLeads },
          convertedToCustomer: { count: convertedLeads, rate: pct(convertedLeads, totalLeads) },
          opportunities: { count: (oppsRes.rows || []).reduce((s: number, r: Record<string, unknown>) => s + num(r.count), 0), totalValue: Math.round(totalOppValue * 100) / 100 },
          wonDeals: { count: wonOpps },
          lostDeals: { count: lostOpps },
          invoices: {
            count: num(invoicesRes.rows?.[0]?.count || 0),
            totalRevenue: Math.round(num(invoicesRes.rows?.[0]?.total_revenue || 0) * 100) / 100,
          },
        },
        leadToCustomerRate: pct(convertedLeads, totalLeads),
        // Win rate over CLOSED deals only (won + lost). The old denominator
        // was every opportunity including open ones, so the rate dropped as
        // the pipeline grew — contradicting crm.rep_performance.
        opportunityWinRate: closedOpps > 0 ? pct(wonOpps, closedOpps) : 0,
        closedDeals: closedOpps,
      };
    },
  },

  {
    name: 'crm.follow_ups',
    labelAr: 'المتابعات المطلوبة',
    descriptionAr: 'يجمع تلقائياً كل ما يحتاج متابعة الآن: مهام متأخرة، مهام تستحق اليوم، فرص تجاوزت تاريخ الإغلاق المتوقع، عملاء محتملون بلا تواصل منذ أكثر من 14 يوماً — مرتبة بالأولوية.',
    permission: 'crm.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        staleDays: { type: 'number', description: 'عدد الأيام بلا تواصل ليُعد العميل المحتمل "متوقفاً" (افتراضي 14)' },
      },
    },
    execute: async (args, ctx) => {
      const staleDays = args.staleDays !== undefined ? Math.max(1, Math.round(num(args.staleDays))) : 14;

      const [overdueTasksRes, dueTodayRes, overdueOppsRes, staleLeadsRes] = await Promise.all([
        guardedQuery(
          `SELECT t.id, t.title, t.due_date::text AS due_date, t.priority, t.assigned_to,
                  u.full_name AS assigned_name, t.lead_id, t.opportunity_id
             FROM tasks t LEFT JOIN users u ON t.assigned_to = u.id
            WHERE t.company_id = $1::uuid AND t.status = 'pending' AND t.due_date < CURRENT_DATE
            ORDER BY t.due_date ASC LIMIT 20`,
          [ctx.companyId]
        ),
        guardedQuery(
          `SELECT t.id, t.title, t.due_date::text AS due_date, t.priority, t.assigned_to,
                  u.full_name AS assigned_name, t.lead_id, t.opportunity_id
             FROM tasks t LEFT JOIN users u ON t.assigned_to = u.id
            WHERE t.company_id = $1::uuid AND t.status = 'pending' AND t.due_date = CURRENT_DATE
            -- P2 fix: priority is text (low/medium/high) — lexicographic DESC
            -- yields medium → low → high, burying HIGH tasks (and LIMIT 20
            -- drops them entirely when busy). Rank explicitly like the
            -- overdue branch does in JS below.
            ORDER BY CASE t.priority WHEN 'high' THEN 3 WHEN 'medium' THEN 2 WHEN 'low' THEN 1 ELSE 0 END DESC,
                     t.due_date ASC LIMIT 20`,
          [ctx.companyId]
        ),
        guardedQuery(
          `SELECT o.id, o.name, o.stage, o.value, o.expected_close_date::text AS expected_close_date,
                  o.assigned_to, u.full_name AS assigned_name, o.customer_id
             FROM opportunities o LEFT JOIN users u ON o.assigned_to = u.id
            WHERE o.company_id = $1::uuid
              AND o.stage NOT IN ('won', 'lost')
              AND o.expected_close_date IS NOT NULL AND o.expected_close_date < CURRENT_DATE
            ORDER BY o.expected_close_date ASC LIMIT 20`,
          [ctx.companyId]
        ),
        guardedQuery(
          `SELECT l.id, l.name, l.phone, l.status, l.rating, l.estimated_value,
                  l.last_contacted_at::text AS last_contacted_at, l.assigned_to, u.full_name AS assigned_name
             FROM leads l LEFT JOIN users u ON l.assigned_to = u.id
            WHERE l.company_id = $1::uuid
              AND l.status IN ('new', 'contacted', 'qualified')
              AND (l.last_contacted_at IS NULL OR l.last_contacted_at < CURRENT_DATE - ($2::int * INTERVAL '1 day'))
            ORDER BY l.rating = 'hot' DESC, l.estimated_value DESC NULLS LAST LIMIT 20`,
          [ctx.companyId, staleDays]
        ),
      ]);

      const priorityRank: Record<string, number> = { high: 3, medium: 2, low: 1 };
      const overdueTasks = (overdueTasksRes.rows || []).map((r: Record<string, unknown>) => ({
        kind: 'overdue_task', id: String(r.id), title: String(r.title), dueDate: r.due_date,
        priority: String(r.priority), assignedTo: r.assigned_name,
        leadId: r.lead_id, opportunityId: r.opportunity_id,
      })).sort((a, b) => (priorityRank[b.priority] || 0) - (priorityRank[a.priority] || 0));
      const dueToday = (dueTodayRes.rows || []).map((r: Record<string, unknown>) => ({
        kind: 'due_today', id: String(r.id), title: String(r.title), dueDate: r.due_date,
        priority: String(r.priority), assignedTo: r.assigned_name,
        leadId: r.lead_id, opportunityId: r.opportunity_id,
      }));
      const overdueOpps = (overdueOppsRes.rows || []).map((r: Record<string, unknown>) => ({
        kind: 'overdue_opportunity', id: String(r.id), name: String(r.name), stage: String(r.stage),
        value: num(r.value), expectedCloseDate: r.expected_close_date, assignedTo: r.assigned_name,
        customerId: r.customer_id,
      }));
      const staleLeads = (staleLeadsRes.rows || []).map((r: Record<string, unknown>) => ({
        kind: 'stale_lead', id: String(r.id), name: String(r.name), phone: r.phone,
        status: String(r.status), rating: String(r.rating), estimatedValue: num(r.estimated_value),
        lastContactedAt: r.last_contacted_at, assignedTo: r.assigned_name,
      }));

      return {
        summary: {
          total: overdueTasks.length + dueToday.length + overdueOpps.length + staleLeads.length,
          overdueTasks: overdueTasks.length,
          dueToday: dueToday.length,
          overdueOpportunities: overdueOpps.length,
          staleLeads: staleLeads.length,
        },
        // Priority order: overdue tasks → overdue opportunities → due today → stale leads
        actions: [...overdueTasks, ...overdueOpps, ...dueToday, ...staleLeads].slice(0, 40),
        hints: [
          'للمهام المتأخرة: أنجزها عبر crm.complete_task أو عدّل تاريخها عبر crm.update_task.',
          'للفرص المتجاوزة: راجع المرحلة عبر crm.update_opportunity_stage (تقدّم للأمام فقط).',
          'للعملاء المتوقفين: سجّل نشاط تواصل عبر crm.create_activity (يحدّث last_contacted_at تلقائياً).',
        ],
      };
    },
  },

  {
    name: 'crm.rep_performance',
    labelAr: 'أداء مندوبي المبيعات',
    descriptionAr: 'يحسب أداء كل مندوب: العملاء المحتملون المسندون، المحولون، الفرص المفتوحة/المكسوبة/الخاسرة، معدل الفوز، قيمة المكسوب، الأنشطة المسجلة.',
    permission: 'crm.view',
    dangerLevel: 'read',
    parameters: EMPTY_PARAMS,
    execute: async (_args, ctx) => {
      const repsRes = await guardedQuery(
        `SELECT u.id, u.full_name AS name,
                (SELECT COUNT(*)::int FROM leads l WHERE l.company_id = $1::uuid AND l.assigned_to = u.id) AS leads_assigned,
                (SELECT COUNT(*)::int FROM leads l WHERE l.company_id = $1::uuid AND l.assigned_to = u.id AND l.status = 'converted') AS leads_converted,
                (SELECT COUNT(*)::int FROM opportunities o WHERE o.company_id = $1::uuid AND o.assigned_to = u.id AND o.stage NOT IN ('won','lost')) AS open_opps,
                (SELECT COUNT(*)::int FROM opportunities o WHERE o.company_id = $1::uuid AND o.assigned_to = u.id AND o.stage = 'won') AS won_opps,
                (SELECT COUNT(*)::int FROM opportunities o WHERE o.company_id = $1::uuid AND o.assigned_to = u.id AND o.stage = 'lost') AS lost_opps,
                (SELECT COALESCE(SUM(o.value), 0) FROM opportunities o WHERE o.company_id = $1::uuid AND o.assigned_to = u.id AND o.stage = 'won') AS won_value,
                (SELECT COUNT(*)::int FROM activities a WHERE a.company_id = $1::uuid AND a.assigned_to = u.id) AS activities_logged
           FROM users u
          WHERE u.company_id = $1::uuid
          ORDER BY won_value DESC NULLS LAST`,
        [ctx.companyId]
      );

      const reps = (repsRes.rows || []).map((r: Record<string, unknown>) => {
        const won = num(r.won_opps);
        const lost = num(r.lost_opps);
        const closed = won + lost;
        return {
          id: String(r.id),
          name: String(r.name),
          leadsAssigned: num(r.leads_assigned),
          leadsConverted: num(r.leads_converted),
          openOpportunities: num(r.open_opps),
          won: won,
          lost: lost,
          winRate: closed > 0 ? Math.round((won / closed) * 1000) / 10 : 0,
          wonValue: Math.round(num(r.won_value) * 100) / 100,
          activitiesLogged: num(r.activities_logged),
        };
      });

      return {
        totalReps: reps.length,
        reps,
        note: 'معدل الفوز = won / (won + lost) للفرص المقفلة فقط.',
      };
    },
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // لوحة المؤشرات — Dashboard
  // ═══════════════════════════════════════════════════════════════════════════
  {
    name: 'reports.dashboard',
    labelAr: 'لوحة المؤشرات الرئيسية',
    descriptionAr: 'يعرض لوحة المؤشرات الرئيسية للشركة: إجمالي الإيرادات والمصروفات والأرباح، مؤشرات المخزون، العملاء، الموردين، الموظفين.',
    permission: 'reports.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        period: { type: 'string', enum: ['today', 'week', 'month', 'year'], description: 'الفترة (اختياري — افتراضياً الشهر)' },
        comparePrevious: { type: 'boolean', description: 'مقارنة بالفترة السابقة (اختياري)' },
      },
    },
    execute: async (args, ctx) => {
      const period = typeof args.period === 'string' ? args.period : 'month';
      const comparePrevious = args.comparePrevious === true;

      const now = new Date();
      // LOCAL calendar day — UTC midnight shifts GMT+3 "today" back a day
      const today = localToday();
      const localDate = (d: Date) => toDateString(d) ?? today;

      let fromDate: string;
      let prevFromDate: string;
      let prevToDate: string;

      switch (period) {
        case 'today':
          fromDate = today;
          prevFromDate = localDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
          prevToDate = prevFromDate;
          break;
        case 'week':
          fromDate = localDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6));
          prevFromDate = localDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 13));
          prevToDate = localDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 7));
          break;
        case 'year':
          fromDate = `${now.getFullYear()}-01-01`;
          prevFromDate = `${now.getFullYear() - 1}-01-01`;
          prevToDate = `${now.getFullYear() - 1}-12-31`;
          break;
        default: // month
          fromDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
          if (now.getMonth() === 0) {
            prevFromDate = `${now.getFullYear() - 1}-12-01`;
            prevToDate = `${now.getFullYear() - 1}-12-31`;
          } else {
            prevFromDate = localDate(new Date(now.getFullYear(), now.getMonth() - 1, 1));
            prevToDate = localDate(new Date(now.getFullYear(), now.getMonth(), 0));
          }
          break;
      }

      // P0-8 fix: the HR block (employee count) and manufacturing block are
      // module-sensitive data. reports.view alone must NOT expose them (a
      // reports viewer without hr.view would read payroll-adjacent KPIs) —
      // gate each block at runtime exactly like the dashboard page does.
      const useAuthStore = (await import('@/modules/auth/store')).useAuthStore;
      const canSeeHr = useAuthStore.getState().hasPermission('hr.view');
      const canSeeManufacturing = useAuthStore.getState().hasPermission('manufacturing.view');
      const { lowStockCount } = await (async () => {
        const lowStockRes = await guardedQuery(`SELECT COUNT(*)::int AS count FROM stock WHERE company_id = $1::uuid AND quantity <= min_stock_alert`, [ctx.companyId]);
        return { lowStockCount: num(lowStockRes.rows?.[0]?.count || 0) };
      })();
      // PROFIT & CASH FROM THE LEDGER — never from document headers.
      // The old block computed `expenses = purchases + payments` (double counts
      // a purchase settled by a voucher) and `netProfit = revenue − expenses`,
      // then labelled accrual invoice totals as "cash flow". One source of
      // truth: POSTED journal entries (revenue 4*, expenses 5*, cash 111*).
      const pnlSql = `
        SELECT
          COALESCE(SUM(CASE WHEN a.code LIKE '4%' THEN je.credit - je.debit ELSE 0 END), 0) AS revenue,
          COALESCE(SUM(CASE WHEN a.code LIKE '5%' THEN je.debit - je.credit ELSE 0 END), 0) AS expenses
        FROM journal_entries je
        JOIN transactions t ON t.id = je.transaction_id
        JOIN accounts a ON a.id = je.account_id
        WHERE je.company_id = $1::uuid AND t.status = 'posted'
          AND t.date::date BETWEEN $2 AND $3`;
      const cashSql = `
        SELECT COALESCE(SUM(je.debit), 0) AS inflow, COALESCE(SUM(je.credit), 0) AS outflow
        FROM journal_entries je
        JOIN transactions t ON t.id = je.transaction_id
        JOIN accounts a ON a.id = je.account_id
        WHERE je.company_id = $1::uuid AND t.status = 'posted'
          AND t.date::date BETWEEN $2 AND $3 AND a.code LIKE '111%'`;
      const [salesRes, pnlRes, cashRes, productRes, customerRes, supplierRes, hrKpiRes, manufacturingRes] = await Promise.all([
        guardedQuery(`SELECT ${BASE_AMOUNT_SUM} AS revenue, COUNT(*)::int AS count FROM sales_invoices WHERE company_id = $1::uuid AND date BETWEEN $2 AND $3 AND status != 'cancelled'`, [ctx.companyId, fromDate, today]),
        guardedQuery(pnlSql, [ctx.companyId, fromDate, today]),
        guardedQuery(cashSql, [ctx.companyId, fromDate, today]),
        guardedQuery(`SELECT COUNT(*)::int AS count FROM products WHERE company_id = $1::uuid`, [ctx.companyId]),
        guardedQuery(`SELECT COUNT(*)::int AS count FROM customers WHERE company_id = $1::uuid`, [ctx.companyId]),
        guardedQuery(`SELECT COUNT(*)::int AS count FROM suppliers WHERE company_id = $1::uuid`, [ctx.companyId]),
        canSeeHr ? hrApi.getHrKpis(ctx.companyId) : Promise.resolve({ success: false } as { success: boolean; data?: Record<string, unknown> }),
        canSeeManufacturing ? manufacturingApi.getManufacturingKpis(ctx.companyId) : Promise.resolve({ success: false } as { success: boolean; data?: Record<string, unknown> }),
      ]);
      if (!pnlRes.success) return { error: pnlRes.error || 'فشل حساب الأرباح من القيود' };
      if (!cashRes.success) return { error: cashRes.error || 'فشل حساب الحركة النقدية' };

      const invoiceTotal = num(salesRes.rows?.[0]?.revenue || 0);
      const invoiceCount = num(salesRes.rows?.[0]?.count || 0);
      const revenue = num(pnlRes.rows?.[0]?.revenue || 0);
      const expenses = num(pnlRes.rows?.[0]?.expenses || 0);
      const cashIn = num(cashRes.rows?.[0]?.inflow || 0);
      const cashOut = num(cashRes.rows?.[0]?.outflow || 0);

      // Previous period comparison — same ledger basis.
      let prevRevenue = 0;
      let prevExpenses = 0;
      if (comparePrevious) {
        const prevPnl = await guardedQuery(pnlSql, [ctx.companyId, prevFromDate, prevToDate]);
        if (!prevPnl.success) return { error: prevPnl.error || 'فشل مقارنة الفترة السابقة' };
        prevRevenue = num(prevPnl.rows?.[0]?.revenue || 0);
        prevExpenses = num(prevPnl.rows?.[0]?.expenses || 0);
      }

      return {
        period,
        financial: {
          revenue: Math.round(revenue * 100) / 100,
          expenses: Math.round(expenses * 100) / 100,
          netProfit: Math.round((revenue - expenses) * 100) / 100,
          revenueChange: comparePrevious && prevRevenue > 0 ? Math.round(((revenue - prevRevenue) / prevRevenue) * 10000) / 100 : undefined,
          expenseChange: comparePrevious && prevExpenses > 0 ? Math.round(((expenses - prevExpenses) / prevExpenses) * 10000) / 100 : undefined,
          basis: 'journal_entries_posted (revenue 4*, expenses 5*)',
        },
        sales: { invoiceCount, averageInvoice: invoiceCount > 0 ? Math.round(invoiceTotal / invoiceCount * 100) / 100 : 0 },
        cashFlow: {
          inflows: Math.round(cashIn * 100) / 100,
          outflows: Math.round(cashOut * 100) / 100,
          net: Math.round((cashIn - cashOut) * 100) / 100,
          basis: 'cash_accounts_111 (posted journal entries)',
        },
        counts: {
          products: num(productRes.rows?.[0]?.count || 0),
          customers: num(customerRes.rows?.[0]?.count || 0),
          suppliers: num(supplierRes.rows?.[0]?.count || 0),
          // hr.view holders only — employee counts are HR data.
          ...(canSeeHr ? { employees: hrKpiRes.data?.totalEmployees || 0 } : {}),
          lowStockItems: lowStockCount,
        },
        // manufacturing.view holders only — production KPIs are module data.
        ...(canSeeManufacturing && manufacturingRes.data ? {
          manufacturing: {
            totalWorkOrders: manufacturingRes.data.totalWorkOrders,
            activeOrders: manufacturingRes.data.activeOrders,
            completedOrders: manufacturingRes.data.completedOrders,
            totalProductionCost: Math.round(num(manufacturingRes.data.totalProductionCost) * 100) / 100,
          },
        } : {}),
        // Disclosure so the model explains WHY a block is missing instead of
        // hallucinating zeros.
        permissionsNote: !canSeeHr || !canSeeManufacturing
          ? `بعض المؤشرات حُجبت لصلاحياتك (${!canSeeHr ? 'موارد بشرية ' : ''}${!canSeeManufacturing ? 'تصنيع' : ''} — تحتاج ${!canSeeHr ? 'hr.view ' : ''}${!canSeeManufacturing ? 'manufacturing.view' : ''})`
          : undefined,
      };
    },
  },
];
