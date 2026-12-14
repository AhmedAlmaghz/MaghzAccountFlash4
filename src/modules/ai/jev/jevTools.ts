/**
 * JEV Tools — Phase J3/J5
 *
 * LLM-callable tools that delegate scoring / ranking to JEV with calibrated
 * confidence. Each tool is a thin wrapper over jevScoring / jevMapReduce —
 * the heavy lifting is in those pure helpers.
 *
 * These tools are READ-only (no confirmation needed) and respect RBAC
 * via the same permission as their domain.
 */

import type { ToolDefinition } from '../types';
import { jevScoreLead, jevScoreStockItem } from './jevScoring';
import { jevSearchAll } from './jevSearch';

export const jevTools: ToolDefinition[] = [
  {
    name: 'jev.search_all',
    descriptionAr: 'بحث موحد احتياطي لمنتصف السلسلة فقط (كيانات غير محلولة بكتلة الحل) — نقطة البداية هي كتلة "حلّ الكيانات" ثم ai.resolve_entities، لا هذه الأداة',
    labelAr: 'بحث موحد (JEV)',
    permission: 'ai.use',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'نص البحث (اسم/رقم/كود)' },
      },
      required: ['query'],
    },
    summarizeArgs: (a) => `بحث موحد: ${String(a.query).slice(0, 40)}`,
    execute: async (args, ctx) => {
      const res = await jevSearchAll(ctx, String(args.query ?? ''));
      return {
        hits: res.hits.map((h) => ({ type: h.type, id: h.id, name: h.name, score: h.score })),
        routedTypes: res.routedTypes,
        dominant: res.dominant,
        jevUsed: res.jevUsed,
        fallback: res.fallback,
        latencyMs: res.latencyMs,
        ranked: res.ranked,
        ambiguous: res.ambiguous,
        ambiguousNote: res.ambiguous
          ? 'نتيجتان متقاربتان — اعرضهما على المستخدم واسأله أيهما يقصد قبل المتابعة'
          : undefined,
      };
    },
  },
  {
    name: 'jev.score_lead',
    descriptionAr: 'قيّم عميلاً محتملاً بأربع درجات متوازية (حاجة/ميزانية/صلاحية/توقيت) عبر JEV — يعيد درجات معايرة ومركباً بأوزان الكود',
    labelAr: 'تقييم عميل محتمل (JEV)',
    permission: 'crm.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'اسم العميل المحتمل' },
        message: { type: 'string', description: 'رسالة العميل أو ملاحظات' },
        employees: { type: 'number', description: 'عدد الموظفين (اختياري)' },
        estimatedValue: { type: 'number', description: 'القيمة المتوقعة (اختياري)' },
      },
      required: ['message'],
    },
    summarizeArgs: (a) => `تقييم: ${String(a.name ?? a.message).slice(0, 40)}`,
    execute: async (args, ctx) => {
      const res = await jevScoreLead(ctx.companyId, {
        name: args.name as string | undefined,
        message: args.message as string,
        employees: args.employees as number | undefined,
        estimatedValue: args.estimatedValue as number | undefined,
      });
      return {
        composite: res.composite,
        confidence: res.confidence,
        jevUsed: res.jevUsed,
        latencyMs: res.latencyMs,
        dimensions: res.dimensions.map((d) => ({ key: d.key, normalized: d.normalized, confidence: d.confidence, score: d.score })),
        verdict: res.composite > 0.65 ? 'مؤهل' : res.composite > 0.40 ? 'يحتاج متابعة' : 'غير مؤهل',
      };
    },
  },
  {
    name: 'jev.score_stock',
    descriptionAr: 'قيّم صنفاً مخزنياً (دوران/ندرة/طلب) عبر JEV — يحدد أولوية إعادة الطلب',
    labelAr: 'تقييم صنف مخزني (JEV)',
    permission: 'inventory.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        productName: { type: 'string', description: 'اسم الصنف' },
        quantity: { type: 'number', description: 'الكمية الحالية' },
        minStock: { type: 'number', description: 'الحد الأدنى' },
        lastMovementDays: { type: 'number', description: 'أيام منذ آخر حركة' },
      },
      required: ['productName'],
    },
    summarizeArgs: (a) => `مخزون: ${String(a.productName).slice(0, 30)}`,
    execute: async (args, ctx) => {
      const res = await jevScoreStockItem(ctx.companyId, {
        productName: args.productName as string,
        quantity: args.quantity as number | undefined,
        minStock: args.minStock as number | undefined,
        lastMovementDays: args.lastMovementDays as number | undefined,
      });
      return {
        composite: res.composite,
        confidence: res.confidence,
        jevUsed: res.jevUsed,
        priority: res.composite > 0.70 ? 'عاجل' : res.composite > 0.45 ? 'متوسط' : 'منخفض',
        dimensions: res.dimensions,
      };
    },
  },
  {
    name: 'jev.rank_customers_churn',
    descriptionAr: 'رتّب العملاء حسب خطر التسرب بدرجة حتمية شفافة من بيانات الفوترة الفعلية (أيام منذ آخر فاتورة مبيعات + عدد الفواتير + الرصيد المستحق) — لا نموذج احتمالي يخمّن من المعرفات. تُعاد الميزات مع كل درجة لتبريرها',
    labelAr: 'ترتيب خطر التسرب',
    permission: 'sales.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        customerIds: { type: 'array', items: { type: 'string' }, description: 'معرفات العملاء (اختياري — إن تُرك فارغاً يُستخدم كل العملاء)' },
        limit: { type: 'number', description: 'عدد النتائج الأعلى (افتراضي 10)' },
      },
    },
    summarizeArgs: (a) => `ترتيب تسرب: ${Array.isArray(a.customerIds) ? (a.customerIds as string[]).length : 'الكل'} عميل`,
    execute: async (args, ctx) => {
      // Phase-0 replacement: the old implementation asked JEV about raw
      // customer UUIDs (`{customerId}` only) — a probability invented from
      // an identifier, presented as churn analytics. This version is
      // deterministic and auditable: risk rises with silence since the
      // last sales invoice. Same SQL shapes as sales.purchase_analysis.
      const { getDbAdapter } = await import('@/core/database/adapters');
      const adapter = await getDbAdapter();
      const ids = (Array.isArray(args.customerIds) ? (args.customerIds as string[]) : [])
        .filter((x) => typeof x === 'string' && x.length > 0)
        .slice(0, 100);
      const limit = Math.min(Math.max(Number(args.limit ?? 10) || 10, 1), 50);
      const params: unknown[] = [ctx.companyId];
      let idFilter = '';
      if (ids.length > 0) {
        params.push(ids);
        idFilter = `AND c.id = ANY($2::uuid[])`;
      }
      const res = await adapter.query<{
        id: string; name: string | null;
        invoice_count: number | string | null;
        total_outstanding: number | string | null;
        last_invoice_date: string | null;
      }>(
        `SELECT c.id, c.name,
                COUNT(i.id)::int AS invoice_count,
                COALESCE(SUM(i.total_amount - i.paid_amount), 0) AS total_outstanding,
                MAX(i.date) AS last_invoice_date
         FROM customers c
         LEFT JOIN sales_invoices i
           ON c.id = i.customer_id AND i.company_id = c.company_id AND i.status != 'cancelled'
         WHERE c.company_id = $1::uuid ${idFilter}
         GROUP BY c.id, c.name
         LIMIT 100`,
        params,
      );
      if (!res.success) return { error: res.error || 'فشل جلب بيانات العملاء' };
      const now = Date.now();
      const ranked = (res.rows ?? []).map((r) => {
        const invoiceCount = Number(r.invoice_count ?? 0);
        const outstanding = Math.round(Number(r.total_outstanding ?? 0) * 100) / 100;
        const lastTs = r.last_invoice_date ? Date.parse(String(r.last_invoice_date)) : NaN;
        const daysSinceLastInvoice = Number.isFinite(lastTs)
          ? Math.max(0, Math.floor((now - lastTs) / 86_400_000))
          : null;
        // Transparent deterministic bands — every feature ships with the
        // score so the model/user can justify or dispute it.
        let churnRisk: number;
        if (daysSinceLastInvoice === null) churnRisk = 0.5; // never invoiced: unknown, not "churning"
        else if (daysSinceLastInvoice >= 180) churnRisk = 0.9;
        else if (daysSinceLastInvoice >= 90) churnRisk = 0.65;
        else if (daysSinceLastInvoice >= 45) churnRisk = 0.4;
        else if (daysSinceLastInvoice >= 20) churnRisk = 0.2;
        else churnRisk = 0.05;
        return {
          customerId: r.id,
          name: r.name,
          churnRisk,
          daysSinceLastInvoice,
          invoiceCount,
          outstanding,
        };
      }).sort((a, b) => b.churnRisk - a.churnRisk).slice(0, limit);
      return {
        ranked,
        basis: 'deterministic: daysSinceLastInvoice bands (>=180d:0.9, >=90d:0.65, >=45d:0.4, >=20d:0.2, else:0.05; never invoiced:0.5 unknown)',
        jevUsed: false,
        jevCalls: 0,
        costUsd: 0,
      };
    },
  },
];
