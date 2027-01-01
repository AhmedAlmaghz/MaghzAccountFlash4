import type { ToolDefinition } from '../types';
import { localToday, localMonthStart, localDateParts } from '../engine/dateUtils';
import { localDateString } from '@/core/utils/date';
import { guardSqlQuery } from '../security/sqlGuard';
import { getDbAdapter } from '@/core/database/adapters';
import { salesApi } from '@/modules/sales/api';
import { purchasesApi } from '@/modules/purchases/api';
import { accountingApi } from '@/modules/accounting/api';
import { inventoryApi } from '@/modules/inventory/api';
import { crmApi } from '@/modules/crm/api';
import { hrApi } from '@/modules/hr/api';
import { useAppStore } from '@/core/store';

/** SELECT-only guarded query (same guard the report tools use).
 *  Phase-4: session-company binding verified by the guard, and the
 *  guard's bounded SQL (LIMIT-appended) is what actually executes —
 *  the old wrapper passed the raw sql through. */
async function guardedQuery(sql: string, params: unknown[]): Promise<{ success: boolean; rows?: Array<Record<string, unknown>>; error?: string }> {
  const expectedCompanyId = useAppStore.getState().activeCompany?.id || undefined;
  const verdict = guardSqlQuery(sql, { params, companyId: expectedCompanyId });
  if (!verdict.ok) return { success: false, error: verdict.error };
  const adapter = await getDbAdapter();
  return adapter.query(verdict.sql, params as []) as unknown as { success: boolean; rows?: Array<Record<string, unknown>>; error?: string };
}

/**
 * Read-only tools (dangerLevel: 'read') — execute immediately without
 * confirmation. Results are intentionally compact (field-picked, row-capped)
 * to keep LLM context small.
 *
 * Folding note (2026-11-07 audit): summary aggregates canonically belong to
 * reportTools.ts (32 tools). These 21 remain for backward compat (`read.*` +
 * summary reads) — new summaries go in reportTools, reads stay here only when
 * they are single-row lookups.
 */

const EMPTY_PARAMS: Record<string, unknown> = { type: 'object', properties: {} };

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

export const readTools: ToolDefinition[] = [
  // ─── Company ─────────────────────────────────────────────────────────────
  {
    name: 'core.get_company_info',
    labelAr: 'معلومات الشركة',
    descriptionAr: 'يعرض معلومات الشركة الحالية: الاسم، العملة الافتراضية، الرقم الضريبي. استخدمه للإجابة عن أسئلة بيانات الشركة.',
    permission: 'core.view',
    dangerLevel: 'read',
    parameters: EMPTY_PARAMS,
    execute: async () => {
      const company = useAppStore.getState().activeCompany;
      if (!company) return { error: 'لا توجد شركة نشطة' };
      return {
        name: company.name,
        nameEn: company.nameEn,
        currency: company.currency,
        taxNumber: company.taxNumber,
        phone: company.phone,
        email: company.email,
      };
    },
  },

  // ─── Sales ───────────────────────────────────────────────────────────────
  {
    name: 'sales.get_sales_summary',
    labelAr: 'ملخص المبيعات',
    descriptionAr: 'يعطي ملخص المبيعات لفترة زمنية: عدد الفواتير، إجمالي المبيعات، المدفوع، المستحق. التواريخ اختيارية بصيغة YYYY-MM-DD — الوضع الافتراضي: الشهر الحالي.',
    permission: 'sales.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        fromDate: { type: 'string', description: 'تاريخ البداية YYYY-MM-DD (اختياري — افتراضياً بداية الشهر الحالي)' },
        toDate: { type: 'string', description: 'تاريخ النهاية YYYY-MM-DD (اختياري — افتراضياً اليوم)' },
      },
    },
    execute: async (args, ctx) => {
      const from = typeof args.fromDate === 'string' ? args.fromDate : localMonthStart();
      const to = typeof args.toDate === 'string' ? args.toDate : localToday();

      // DB-side aggregate. The old client-side filter (500 newest invoices →
      // filter in JS) silently returned WRONG totals for any range older
      // than the newest 500 invoices.
      const res = await guardedQuery(
        `SELECT COUNT(*)::int AS invoice_count,
                COALESCE(SUM(total_amount), 0) AS total_sales,
                COALESCE(SUM(paid_amount), 0) AS total_paid
         FROM sales_invoices
         WHERE company_id = $1::uuid AND status != 'cancelled'
           AND date BETWEEN $2 AND $3`,
        [ctx.companyId, from, to],
      );
      if (!res.success || !res.rows) return { error: res.error || 'فشل جلب ملخص المبيعات' };
      const row = res.rows[0] || {};
      const total = num(row.total_sales);
      const paid = num(row.total_paid);
      return {
        period: { from, to },
        invoiceCount: num(row.invoice_count),
        totalSales: Math.round(total * 100) / 100,
        totalPaid: Math.round(paid * 100) / 100,
        totalOutstanding: Math.round((total - paid) * 100) / 100,
      };
    },
  },
  {
    name: 'sales.get_invoices',
    labelAr: 'فواتير المبيعات',
    descriptionAr: 'يعرض قائمة فواتير المبيعات (رقم الفاتورة، العميل، التاريخ، الإجمالي، المدفوع، الحالة). يمكن التصفية حسب الحالة.',
    permission: 'sales.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['draft', 'posted', 'paid', 'partially_paid', 'cancelled'], description: 'تصفية حسب الحالة (اختياري)' },
        limit: { type: 'number', description: 'عدد النتائج (افتراضي 10، أقصى 200) — ارفعه لرؤية كل النتائج' },
        page: { type: 'number', description: 'رقم الصفحة (افتراضي 1) — استخدمه مع limit لاستكمال ما بعد الحد الأقصى' },
      },
    },
    execute: async (args, ctx) => {
      const limit = Math.min(Math.max(num(args.limit) || 10, 1), 200);
      const page = Math.max(1, Math.floor(num(args.page) || 1));
      const status = typeof args.status === 'string' && args.status ? args.status : undefined;
      const res = await salesApi.getInvoicesPaginated(ctx.companyId, page, limit, { status });
      if (!res.success || !res.data) return { error: res.error || 'فشل جلب الفواتير' };
      const total = Number(res.data.total) || res.data.items.length;
      const shown = res.data.items.length;
      return {
        total,
        returned: shown,
        page,
        hasMore: page * limit < total,
        ...(page * limit < total ? { nextPage: page + 1 } : {}),
        invoices: res.data.items.map((i) => ({
          id: i.id,
          number: i.invoiceNumber,
          customer: i.customer?.name,
          date: i.date,
          total: i.totalAmount,
          paid: i.paidAmount,
          outstanding: (i.totalAmount || 0) - (i.paidAmount || 0),
          currency: i.currencyCode,
          status: i.status,
        })),
      };
    },
  },
  {
    name: 'sales.get_ar_aging',
    labelAr: 'أعمار ذمم العملاء',
    descriptionAr: 'يعرض المبالغ المستحقة على العملاء مقسمة حسب فترات التأخير (0-30، 31-60، 61-90، +90 يوم).',
    permission: 'sales.view',
    dangerLevel: 'read',
    parameters: EMPTY_PARAMS,
    execute: async (_args, ctx) => {
      const res = await salesApi.getCustomerArAging(ctx.companyId);
      if (!res.success || !res.data) return { error: res.error || 'فشل جلب الذمم' };
      const customers = res.data.slice(0, 20).map((c) => ({
        customer: c.customerName,
        totalDue: c.totalDue,
        buckets: Object.fromEntries(c.buckets.map((b) => [b.period, b.amount])),
      }));
      return {
        totalOutstanding: Math.round(res.data.reduce((s, c) => s + num(c.totalDue), 0) * 100) / 100,
        customersCount: res.data.length,
        topCustomers: customers,
      };
    },
  },
  {
    name: 'sales.get_customer_statement',
    labelAr: 'كشف حساب عميل',
    descriptionAr: 'يعرض كشف حساب عميل محدد (الفواتير والسندات والرصيد). افتراضياً آخر 30 حركة؛ بوضع mode="full" يعرض أول limit حركة (افتراضي 100) مع مجاميع المدين/الدائن والمستحق وتفصيل أعمار الديون. يتطلب معرف العميل من كتلة الحل أو ai.resolve_entities.',
    permission: 'sales.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        customerId: { type: 'string', description: 'معرف العميل (UUID)' },
        mode: { type: 'string', enum: ['recent', 'full'], description: 'recent = آخر 30 حركة (افتراضي)؛ full = أول limit حركة + مجاميع + أعمار ديون' },
        limit: { type: 'number', description: 'عدد الحركات في وضع full (افتراضي 100، أقصى 200)' },
      },
      required: ['customerId'],
    },
    execute: async (args, ctx) => {
      const customerId = String(args.customerId || '');
      if (!customerId) return { error: 'customerId مطلوب' };
      const res = await salesApi.getCustomerStatement(customerId, ctx.companyId);
      if (!res.success || !res.data) return { error: res.error || 'فشل جلب الكشف' };
      const rows = res.data;
      const full = args.mode === 'full';
      const base = {
        rowsCount: rows.length,
        finalBalance: rows.length > 0 ? rows[rows.length - 1].balance : 0,
        statement: (full ? rows.slice(0, Math.min(Math.max(num(args.limit) || 100, 1), 200)) : rows.slice(-30)).map((r) => ({
          date: r.date,
          type: r.documentType,
          number: r.documentNumber,
          notes: r.notes || '',
          debit: r.debit,
          credit: r.credit,
          balance: r.balance,
        })),
      };
      if (!full) return base;
      // Phase-10 merge (sales.customer_statement removed): totals + aging.
      const totalDebit = rows.reduce((s, r) => s + num(r.debit), 0);
      const totalCredit = rows.reduce((s, r) => s + num(r.credit), 0);
      const agingBuckets: { label: string; amount: number }[] = [];
      try {
        const agingRes = await salesApi.getCustomerArAging(ctx.companyId);
        if (agingRes.success && agingRes.data) {
          for (const a of agingRes.data) {
            if (a.customerId === customerId) {
              for (const b of a.buckets) agingBuckets.push({ label: b.period, amount: b.amount });
            }
          }
        }
      } catch { /* aging is supplementary — never fail the statement */ }
      return {
        ...base,
        totalDebit: Math.round(totalDebit * 100) / 100,
        totalCredit: Math.round(totalCredit * 100) / 100,
        outstanding: Math.round((totalDebit - totalCredit) * 100) / 100,
        aging: agingBuckets,
      };
    },
  },

  // ─── Purchases ───────────────────────────────────────────────────────────
  {
    name: 'purchases.get_invoices',
    labelAr: 'فواتير المشتريات',
    descriptionAr: 'يعرض قائمة فواتير المشتريات (الرقم، المورد، التاريخ، الإجمالي، الحالة). يمكن التصفية حسب الحالة.',
    permission: 'purchases.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['draft', 'posted', 'paid', 'partially_paid', 'cancelled'] },
        limit: { type: 'number', description: 'عدد النتائج (افتراضي 10، أقصى 200) — ارفعه لرؤية كل النتائج' },
        page: { type: 'number', description: 'رقم الصفحة (افتراضي 1)' },
      },
    },
    execute: async (args, ctx) => {
      const limit = Math.min(Math.max(num(args.limit) || 10, 1), 200);
      const page = Math.max(1, Math.floor(num(args.page) || 1));
      const status = typeof args.status === 'string' && args.status ? args.status : undefined;
      const res = await purchasesApi.getInvoicesPaginated(ctx.companyId, page, limit, { status });
      if (!res.success || !res.data) return { error: res.error || 'فشل جلب الفواتير' };
      const total = Number(res.data.total) || res.data.items.length;
      return {
        total,
        returned: res.data.items.length,
        page,
        hasMore: page * limit < total,
        ...(page * limit < total ? { nextPage: page + 1 } : {}),
        invoices: res.data.items.map((i) => ({
          id: i.id,
          number: i.invoiceNumber,
          supplier: i.supplier?.name,
          date: i.date,
          total: i.totalAmount,
          paid: i.paidAmount,
          status: i.status,
        })),
      };
    },
  },
  {
    name: 'purchases.get_ap_aging_total',
    labelAr: 'إجمالي مستحقات الموردين',
    descriptionAr: 'يعطي إجمالي المبالغ المستحقة للموردين (ذمم المشتريات غير المسددة).',
    permission: 'purchases.view',
    dangerLevel: 'read',
    parameters: EMPTY_PARAMS,
    execute: async (_args, ctx) => {
      const res = await purchasesApi.getApAgingTotal(ctx.companyId);
      if (!res.success) return { error: res.error || 'فشل الجلب' };
      return { totalOutstandingToSuppliers: res.total ?? 0 };
    },
  },

  // ─── Accounting ──────────────────────────────────────────────────────────
  {
    name: 'accounting.get_trial_balance',
    labelAr: 'ميزان المراجعة',
    descriptionAr: 'يعرض ميزان المراجعة: إجمالي المدين والدائن وتوازنهما وأكبر الحسابات رصيداً، حتى تاريخ اختياري (asOfDate). استخدمه للأسئلة المالية العامة.',
    permission: 'accounting.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        asOfDate: { type: 'string', description: 'تاريخ حتى YYYY-MM-DD (اختياري — افتراضياً حتى اليوم)' },
      },
    },
    execute: async (args, ctx) => {
      const res = await accountingApi.getTrialBalance(ctx.companyId, typeof args.asOfDate === 'string' ? args.asOfDate : undefined);
      if (!res.success || !res.data) return { error: res.error || 'فشل جلب الميزان' };
      const rows = res.data.map((r) => ({
        code: r.accountCode,
        name: r.accountName,
        debit: num(r.debit),
        credit: num(r.credit),
        balance: num(r.balance),
      }));
      const top = [...rows].sort((a, b) => Math.abs(b.balance) - Math.abs(a.balance)).slice(0, 15);
      const totalDebit = rows.reduce((s, r) => s + r.debit, 0);
      const totalCredit = rows.reduce((s, r) => s + r.credit, 0);
      return {
        totalDebit: Math.round(totalDebit * 100) / 100,
        totalCredit: Math.round(totalCredit * 100) / 100,
        isBalanced: Math.abs(totalDebit - totalCredit) < 0.01,
        accountsCount: rows.length,
        topAccounts: top,
      };
    },
  },
  {
    name: 'accounting.get_profit_loss',
    labelAr: 'قائمة الدخل',
    descriptionAr: 'يعرض قائمة الدخل (الإيرادات والمصروفات وصافي الربح) لفترة زمنية. التواريخ اختيارية بصيغة YYYY-MM-DD.',
    permission: 'accounting.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        fromDate: { type: 'string', description: 'YYYY-MM-DD (اختياري)' },
        toDate: { type: 'string', description: 'YYYY-MM-DD (اختياري)' },
      },
    },
    execute: async (args, ctx) => {
      // Phase-5 merge (twin accounting.profit_loss removed): explicit ranges
      // default to month-start..today (the API's own default is today-only),
      // and the previous same-length period is fetched for change %.
      const from = typeof args.fromDate === 'string' && args.fromDate ? args.fromDate : localMonthStart();
      const to = typeof args.toDate === 'string' && args.toDate ? args.toDate : localToday();
      const res = await accountingApi.getProfitLoss(ctx.companyId, from, to);
      if (!res.success || !res.data) return { error: res.error || 'فشل جلب قائمة الدخل' };
      const rows = res.data.map((a) => ({
        code: a.code,
        name: a.nameAr || a.nameEn || '',
        type: a.type,
        balance: num(a.balance),
      }));
      const revenue = rows.filter((r) => r.type === 'revenue').reduce((s, r) => s + r.balance, 0);
      const expenses = rows.filter((r) => r.type === 'expense').reduce((s, r) => s + r.balance, 0);
      // Previous-period comparison (merged from the removed twin).
      let revenueChange: number | undefined;
      let expenseChange: number | undefined;
      try {
        const daysDiff = Math.max(1, Math.round((new Date(to).getTime() - new Date(from).getTime()) / 86400000));
        const prevTo = new Date(from);
        prevTo.setDate(prevTo.getDate() - 1);
        const prevFrom = new Date(prevTo);
        prevFrom.setDate(prevFrom.getDate() - daysDiff);
        const fmt = (d: Date) => localDateString(d);
        const prev = await accountingApi.getProfitLoss(ctx.companyId, fmt(prevFrom), fmt(prevTo));
        if (prev.success && prev.data) {
          const prevRevenue = prev.data.filter((a) => a.type === 'revenue').reduce((s, a) => s + num(a.balance), 0);
          const prevExpenses = prev.data.filter((a) => a.type === 'expense').reduce((s, a) => s + num(a.balance), 0);
          if (prevRevenue > 0) revenueChange = Math.round(((revenue - prevRevenue) / prevRevenue) * 10000) / 100;
          if (prevExpenses > 0) expenseChange = Math.round(((expenses - prevExpenses) / prevExpenses) * 10000) / 100;
        }
      } catch { /* comparison is best-effort */ }
      return {
        period: { from, to },
        totalRevenue: Math.round(revenue * 100) / 100,
        totalExpenses: Math.round(expenses * 100) / 100,
        netProfit: Math.round((revenue - expenses) * 100) / 100,
        revenueChange,
        expenseChange,
        topAccounts: [...rows].sort((a, b) => Math.abs(b.balance) - Math.abs(a.balance)).slice(0, 12),
      };
    },
  },

  // ─── Inventory ───────────────────────────────────────────────────────────
  {
    name: 'inventory.get_products',
    labelAr: 'قائمة المنتجات',
    descriptionAr: 'يعرض قائمة المنتجات (الكود، الاسم، سعر البيع، سعر التكلفة، الكمية). يمكن البحث بالاسم أو الكود.',
    permission: 'inventory.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        search: { type: 'string', description: 'نص البحث (اختياري)' },
        limit: { type: 'number', description: 'عدد النتائج (افتراضي 10، أقصى 50)' },
      },
    },
    execute: async (args, ctx) => {
      const limit = Math.min(Math.max(num(args.limit) || 10, 1), 50); // Phase-6: register twins merged (cap was 50 there)
      const search = typeof args.search === 'string' && args.search ? args.search : undefined;
      const res = await inventoryApi.getProductsPaginated(ctx.companyId, 1, limit, { search });
      if (!res.success || !res.data) return { error: res.error || 'فشل جلب المنتجات' };
      return {
        total: res.data.total,
        products: res.data.items.map((p) => ({
          id: p.id,
          code: p.code,
          name: p.nameAr,
          salePrice: p.salePrice,
          costPrice: p.costPrice,
          quantity: p.quantity,
          unit: p.unitName || p.unit,
        })),
      };
    },
  },

  // ─── CRM ─────────────────────────────────────────────────────────────────
  {
    name: 'crm.get_leads',
    labelAr: 'العملاء المحتملين',
    descriptionAr: 'يعرض قائمة العملاء المحتملين (الاسم، الهاتف، الحالة، التقييم، القيمة المتوقعة).',
    permission: 'crm.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['new', 'contacted', 'qualified', 'converted', 'lost'] },
      },
    },
    execute: async (args, ctx) => {
      const res = await crmApi.getLeads(ctx.companyId);
      if (!res.success || !res.data) return { error: res.error || 'فشل جلب العملاء' };
      const status = typeof args.status === 'string' && args.status ? args.status : undefined;
      const filtered = status ? res.data.filter((l) => l.status === status) : res.data;
      return {
        total: filtered.length,
        leads: filtered.slice(0, 20).map((l) => ({
          id: l.id,
          name: l.name,
          phone: l.phone,
          status: l.status,
          rating: l.rating,
          estimatedValue: l.estimatedValue,
          assignedTo: l.assignedName,
        })),
      };
    },
  },
  {
    name: 'crm.get_opportunities',
    labelAr: 'الفرص البيعية',
    descriptionAr: 'يعرض الفرص البيعية وقيمة خط الأنابيب (pipeline) حسب المرحلة.',
    permission: 'crm.view',
    dangerLevel: 'read',
    parameters: EMPTY_PARAMS,
    execute: async (_args, ctx) => {
      const res = await crmApi.getOpportunities(ctx.companyId);
      if (!res.success || !res.data) return { error: res.error || 'فشل جلب الفرص' };
      const open = res.data.filter((o) => o.stage !== 'won' && o.stage !== 'lost');
      const pipelineValue = open.reduce((s, o) => s + num(o.value), 0);
      const weighted = open.reduce((s, o) => s + num(o.value) * (num(o.probability) / 100), 0);
      return {
        openCount: open.length,
        pipelineValue: Math.round(pipelineValue * 100) / 100,
        weightedValue: Math.round(weighted * 100) / 100,
        opportunities: res.data.slice(0, 20).map((o) => ({
          id: o.id,
          name: o.name,
          value: o.value,
          stage: o.stage,
          probability: o.probability,
        })),
      };
    },
  },
  {
    name: 'crm.get_tasks',
    labelAr: 'مهام المتابعة',
    descriptionAr: 'يعرض قائمة مهام المتابعة (العنوان، الأولوية، الحالة، تاريخ الاستحقاق، هل متأخرة). يمكن الفلترة بالحالة والأولوية.',
    permission: 'crm.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['pending', 'completed', 'cancelled'] },
        priority: { type: 'string', enum: ['low', 'medium', 'high'] },
      },
    },
    execute: async (args, ctx) => {
      const res = await crmApi.getTasks(ctx.companyId);
      if (!res.success || !res.data) return { error: res.error || 'فشل جلب المهام' };
      const status = typeof args.status === 'string' && args.status ? args.status : undefined;
      const priority = typeof args.priority === 'string' && args.priority ? args.priority : undefined;
      let filtered = res.data;
      if (status) filtered = filtered.filter((t) => t.status === status);
      if (priority) filtered = filtered.filter((t) => t.priority === priority);
      // Lexicographic YYYY-MM-DD compare — no Date parsing, no UTC shift.
      const todayStr = localToday();
      const isOverdue = (t: { status?: string; dueDate?: string | null }) =>
        t.status === 'pending' && typeof t.dueDate === 'string' && !!t.dueDate && t.dueDate < todayStr;
      return {
        total: filtered.length,
        overdue: filtered.filter(isOverdue).length,
        tasks: filtered.slice(0, 20).map((t) => ({
          id: t.id,
          title: t.title,
          status: t.status,
          priority: t.priority,
          dueDate: t.dueDate,
          overdue: isOverdue(t),
          assignedTo: t.assignedName,
          leadId: t.leadId,
          opportunityId: t.opportunityId,
          customerId: t.customerId,
        })),
      };
    },
  },
  {
    name: 'crm.get_activities',
    labelAr: 'سجل الأنشطة',
    descriptionAr: 'يعرض سجل أنشطة التواصل (اتصالات، اجتماعات، زيارات). يمكن الفلترة بالنوع.',
    permission: 'crm.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['call', 'meeting', 'email', 'visit', 'note'] },
      },
    },
    execute: async (args, ctx) => {
      const res = await crmApi.getActivities(ctx.companyId);
      if (!res.success || !res.data) return { error: res.error || 'فشل جلب الأنشطة' };
      const type = typeof args.type === 'string' && args.type ? args.type : undefined;
      const filtered = type ? res.data.filter((a) => a.type === type) : res.data;
      return {
        total: filtered.length,
        activities: filtered.slice(0, 20).map((a) => ({
          id: a.id,
          type: a.type,
          subject: a.subject,
          activityDate: a.activityDate,
          durationMinutes: a.durationMinutes,
          assignedTo: a.assignedName,
          leadId: a.leadId,
          opportunityId: a.opportunityId,
          customerId: a.customerId,
        })),
      };
    },
  },

  // ─── HR ──────────────────────────────────────────────────────────────────
  {
    name: 'hr.get_employees',
    labelAr: 'قائمة الموظفين',
    descriptionAr: 'يعرض قائمة الموظفين (الرقم، الاسم، القسم، المنصب، الراتب الأساسي، الحالة).',
    permission: 'hr.view',
    dangerLevel: 'read',
    parameters: EMPTY_PARAMS,
    execute: async (_args, ctx) => {
      const res = await hrApi.getEmployees(ctx.companyId);
      if (!res.success || !res.data) return { error: res.error || 'فشل جلب الموظفين' };
      const active = res.data.filter((e) => e.isActive);
      return {
        totalEmployees: res.data.length,
        activeEmployees: active.length,
        employees: res.data.slice(0, 25).map((e) => ({
          id: e.id,
          number: e.employeeNumber,
          name: e.fullName,
          department: e.departmentName,
          position: e.position,
          baseSalary: e.baseSalary,
          isActive: e.isActive,
        })),
      };
    },
  },

  // ─── AI Analytics Read Tools ─────────────────────────────────────────────

  {
    name: 'read.employee_payroll_history',
    labelAr: 'سجل رواتب الموظف',
    descriptionAr: 'يعرض سجل مسيرات الرواتب لموظف معين مع التفاصيل (الراتب الأساسي، البدلات، الخصومات، صافي الراتب). يمكن تحديد الموظف أو عرض آخر المسيرات.',
    // P0-6 fix: this tool reads module data gated by hr.view — ai.use alone
    // leaked it to every AI user (e.g. sales_rep without hr.view).
    permission: 'hr.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        employeeId: { type: 'string', description: 'معرف الموظف (UUID، اختياري — إذا لم يُحدد يعرض آخر 6 مسيرات)' },
        limit: { type: 'number', description: 'عدد مسيرات الرواتب (افتراضي 6، أقصى 12)' },
      },
    },
    execute: async (args, ctx) => {
      const limit = Math.min(Math.max(num(args.limit) || 6, 1), 12);
      const employeeId = args.employeeId ? String(args.employeeId) : undefined;
      const res = await hrApi.getPayrollRuns(ctx.companyId);
      if (!res.success || !res.data) return { error: res.error || 'فشل جلب مسيرات الرواتب' };
      const runs = res.data
        .sort((a, b) => b.year - a.year || b.month - a.month)
        .slice(0, limit);
      const all = runs.map((r) => {
        const empLines = employeeId ? r.lines.filter((l) => l.employeeId === employeeId) : r.lines;
        return {
          runLabel: `${r.month}/${r.year}`,
          status: r.status,
          totalAmount: r.totalAmount,
          lines: empLines.slice(0, 10).map((l) => ({
            employee: l.employeeName,
            baseSalary: l.baseSalary,
            allowances: l.allowances,
            deductions: l.deductions,
            overtime: l.overtime,
            netSalary: l.netSalary,
          })),
        };
      });
      return { runs: all };
    },
  },
  {
    name: 'read.attendance_summary',
    labelAr: 'ملخص الحضور',
    descriptionAr: 'يعرض ملخص الحضور والانصراف لفترة محددة (عدد الحاضرين، الغائبين، المتأخرين، في إجازة ونسبة الحضور). يمكن تحديد الشهر والسنة، أو تمرير date (YYYY-MM-DD) لعرض حضور يوم واحد مع إجمالي الموظفين.',
    // P0-6 fix: this tool reads module data gated by hr.view — ai.use alone
    // leaked it to every AI user (e.g. sales_rep without hr.view).
    permission: 'hr.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        month: { type: 'number', description: 'رقم الشهر (1-12، افتراضي الشهر الحالي)' },
        year: { type: 'number', description: 'السنة (افتراضي السنة الحالية)' },
        date: { type: 'string', description: 'تاريخ محدد YYYY-MM-DD لعرض حضور يوم واحد بدل ملخص الشهر (اختياري)' },
      },
    },
    execute: async (args, ctx) => {
      const now = new Date();
      const dateStr = typeof args.date === 'string' && args.date ? args.date : '';
      const parsed = dateStr ? localDateParts(dateStr) : null;
      if (dateStr && !parsed) return { error: 'صيغة التاريخ غير صالحة — استخدم YYYY-MM-DD' };
      const month = parsed ? parsed.month : (num(args.month) || (now.getMonth() + 1));
      const year = parsed ? parsed.year : (num(args.year) || now.getFullYear());
      const res = await hrApi.getAttendance(ctx.companyId, month, year);
      if (!res.success || !res.data) return { error: res.error || 'فشل جلب الحضور' };
      const records = res.data;
      // Phase-9 merge (hr.attendance_report removed): single-day mode with
      // company headcount denominator, mirroring the deleted report exactly.
      if (parsed) {
        const dayRecords = records.filter((r) => r.date === dateStr);
        const kpiRes = await hrApi.getHrKpis(ctx.companyId);
        const totalEmployees = kpiRes.data?.totalEmployees || dayRecords.length;
        const dPresent = dayRecords.filter((r) => r.status === 'present').length;
        const dLate = dayRecords.filter((r) => r.status === 'late').length;
        return {
          date: dateStr,
          present: dPresent,
          late: dLate,
          absent: dayRecords.filter((r) => r.status === 'absent').length,
          onLeave: dayRecords.filter((r) => r.status === 'on_leave').length,
          total: totalEmployees,
          recorded: dayRecords.length,
          attendanceRate: totalEmployees ? Math.round(((dPresent + dLate) / totalEmployees) * 10000) / 100 : 0,
          details: dayRecords.slice(0, 50).map((r) => ({
            employee: r.employeeName,
            date: r.date,
            checkIn: r.checkIn,
            checkOut: r.checkOut,
            status: r.status,
          })),
        };
      }
      const present = records.filter((r) => r.status === 'present').length;
      const absent = records.filter((r) => r.status === 'absent').length;
      const late = records.filter((r) => r.status === 'late').length;
      const onLeave = records.filter((r) => r.status === 'on_leave').length;
      return {
        period: `${month}/${year}`,
        totalRecords: records.length,
        present,
        absent,
        late,
        onLeave,
        attendanceRate: records.length ? Math.round((present / records.length) * 10000) / 100 : 0,
        details: records.slice(0, 20).map((r) => ({
          employee: r.employeeName,
          date: r.date,
          checkIn: r.checkIn,
          checkOut: r.checkOut,
          status: r.status,
        })),
      };
    },
  },
  {
    name: 'read.end_of_service',
    labelAr: 'مكافأة نهاية الخدمة',
    descriptionAr: 'يعرض تفاصيل مكافأة نهاية الخدمة للموظفين (الراتب الأخير، سنوات الخدمة، قيمة المكافأة، سبب الاستحقاق، الحالة). يمكن التصفية بمعرف الموظف.',
    // P0-6 fix: this tool reads module data gated by hr.view — ai.use alone
    // leaked it to every AI user (e.g. sales_rep without hr.view).
    permission: 'hr.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        employeeId: { type: 'string', description: 'معرف الموظف (UUID، اختياري)' },
      },
    },
    execute: async (args, ctx) => {
      const employeeId = args.employeeId ? String(args.employeeId) : undefined;
      const res = await hrApi.getEndOfServices(ctx.companyId);
      if (!res.success || !res.data) return { error: res.error || 'فشل جلب نهاية الخدمة' };
      let filtered = res.data;
      if (employeeId) filtered = filtered.filter((e) => e.employeeId === employeeId);
      // P3 fix: total only approved/paid rows (real liabilities). The old
      // sum swept drafts (estimates) and cancelled rows into totalEosAmount.
      const totalEos = filtered
        .filter((e) => e.status === 'approved' || e.status === 'paid')
        .reduce((s, e) => s + num(e.eosAmount), 0);
      return {
        totalCalculations: filtered.length,
        totalEosAmount: Math.round(totalEos * 100) / 100,
        items: filtered.slice(0, 20).map((e) => ({
          employee: e.employeeName,
          terminationDate: e.terminationDate,
          serviceYears: e.serviceYears,
          lastSalary: e.lastSalary,
          eosAmount: e.eosAmount,
          reason: e.reason,
          status: e.status,
        })),
      };
    },
  },
  // ─── HR: KPIs ────────────────────────────────────────────────────────────

  // ─── Inventory: KPIs ─────────────────────────────────────────────────────

];
