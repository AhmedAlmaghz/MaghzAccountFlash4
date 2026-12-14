import type { ToolDefinition } from '../types';
import type { Permission } from '@/modules/auth/types';
import { useAuthStore } from '@/modules/auth/store';
import {
  ANALYTICS_CATALOG, getAnalyticsView, getStaticViewColumns,
  executeAnalyticsQuery, listSavedQueries, touchSavedQuery,
  type AnalyticsQuerySpec, type FilterOp, type AggregateFn,
} from '@/core/analytics';
import { guardedQuery } from './reportCommon';

/**
 * Analytics tools (Phase 4) — the AI talks to the SAME catalog/engine as the
 * explorer screen. No raw SQL is ever accepted from the model: it sends a
 * typed spec (view/columns/groupBy/measures/filters), the engine compiles it
 * with bound parameters, and every statement still passes sqlGuard via
 * guardedQuery. Per-view RBAC is enforced here in addition to reports.view.
 */

const AGGS: AggregateFn[] = ['sum', 'avg', 'count', 'min', 'max'];
const OPS: FilterOp[] = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'startsWith', 'between', 'in', 'isNull', 'isNotNull'];

function hasPerm(p: string): boolean {
  return useAuthStore.getState().hasPermission(p as Permission);
}

function canAudit(): boolean {
  return hasPerm('settings.audit_log') || hasPerm('settings.edit');
}

/** Adapter facade: every engine statement goes through the SQL guard first. */
function guardedAdapter() {
  return {
    query: async <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
      guardedQuery(sql, params ?? []) as Promise<{ success: boolean; rows?: T[]; error?: string }>,
  };
}

function normalizeRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v;
  }
  return out;
}

function parseSpec(args: Record<string, unknown>, limitCap = 200): AnalyticsQuerySpec {
  const view = String(args.view ?? '');
  const measuresRaw = Array.isArray(args.measures) ? args.measures : [];
  const measures = measuresRaw
    .filter((m): m is Record<string, unknown> => typeof m === 'object' && m !== null)
    .map((m) => ({
      column: String(m.column ?? ''),
      agg: (AGGS.includes(m.agg as AggregateFn) ? m.agg : 'sum') as AggregateFn,
    }))
    .filter((m) => m.column);
  const filtersRaw = Array.isArray(args.filters) ? args.filters : [];
  const filters = filtersRaw
    .filter((f): f is Record<string, unknown> => typeof f === 'object' && f !== null)
    .map((f) => ({
      column: String(f.column ?? ''),
      op: (OPS.includes(f.op as FilterOp) ? f.op : 'eq') as FilterOp,
      value: f.value as string | number | boolean | Array<string | number> | undefined,
    }))
    .filter((f) => f.column);
  const sortRaw = (args.sort && typeof args.sort === 'object') ? args.sort as Record<string, unknown> : null;
  const limit = Math.min(limitCap, Math.max(5, Math.floor(Number(args.limit) || 50)));
  return {
    view,
    columns: Array.isArray(args.columns) ? args.columns.map(String) : undefined,
    groupBy: Array.isArray(args.groupBy) ? args.groupBy.map(String) : undefined,
    measures: measures.length ? measures : undefined,
    filters: filters.length ? filters : undefined,
    dateFrom: typeof args.fromDate === 'string' && args.fromDate ? args.fromDate : null,
    dateTo: typeof args.toDate === 'string' && args.toDate ? args.toDate : null,
    includeDeleted: Boolean(args.includeDeleted),
    includeCancelled: Boolean(args.includeCancelled),
    sort: sortRaw?.column ? { column: String(sortRaw.column), dir: sortRaw.dir === 'asc' ? 'asc' : 'desc' } : null,
    page: 1,
    pageSize: limit,
  };
}

async function runSpec(spec: AnalyticsQuerySpec, ctx: { companyId: string; userId: string }) {
  const entry = getAnalyticsView(spec.view);
  if (!entry) return { error: `منظر غير معروف: ${spec.view}. استخدم analytics.list_views لاكتشاف المناظر.` };
  if (!hasPerm(entry.permission)) return { error: `ليست لديك صلاحية عرض منظر ${entry.name} (${entry.permission})` };
  const cols = getStaticViewColumns(entry);
  let effective = spec;
  let warning: string | undefined;
  if (spec.includeDeleted && !canAudit()) {
    effective = { ...spec, includeDeleted: false };
    warning = 'تم تجاهل includeDeleted: إظهار المحذوف يتطلب صلاحية تدقيق (settings.audit_log أو settings.edit).';
  }
  try {
    const res = await executeAnalyticsQuery(guardedAdapter(), effective, ctx.companyId, cols);
    return {
      view: res.view,
      count: res.totalCount,
      totals: res.totals,
      columns: res.outputColumns,
      rows: res.rows.map(normalizeRow),
      ...(warning ? { warning } : {}),
    };
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'فشل تنفيذ الاستعلام التحليلي' };
  }
}

export const analyticsTools: ToolDefinition[] = [
  {
    name: 'analytics.list_views',
    labelAr: 'قائمة المناظر التحليلية',
    descriptionAr: 'يكتشف مناظر قاعدة البيانات التحليلية المتاحة (مبيعات/مشتريات/حسابات/مخازن/موظفون...) مع الوصف والنطاق. الخطوة الأولى لأي استعلام تحليلي حر. يدعم فلتر domain اختياري.',
    permission: 'reports.view',
    dangerLevel: 'read',
    route: '/reports/analytics-explorer',
    parameters: {
      type: 'object', properties: {
        domain: { type: 'string', enum: ['sales', 'purchases', 'accounting', 'inventory', 'parties', 'hr', 'pos', 'manufacturing', 'crm', 'settings'] },
      },
    },
    execute: async (args) => {
      const domain = typeof args.domain === 'string' ? args.domain : null;
      const views = ANALYTICS_CATALOG
        .filter((v) => hasPerm(v.permission))
        .filter((v) => !domain || v.domain === domain)
        .map((v) => ({
          name: v.name, labelAr: v.labelAr, descriptionAr: v.descriptionAr,
          domain: v.domain, dateColumn: v.dateColumn,
          operational: Boolean(v.operational),
          columns: getStaticViewColumns(v).length,
        }));
      return { count: views.length, views };
    },
  },
  {
    name: 'analytics.describe_view',
    labelAr: 'وصف أعمدة منظر',
    descriptionAr: 'يعرض أعمدة منظر تحليلي مع نوع كل عمود ودوره (بُعد/مقياس/تاريخ) قبل الاستعلام منه — لا تخترع أسماء أعمدة أبداً، صِف المنظر أولاً عند الحاجة.',
    permission: 'reports.view',
    dangerLevel: 'read',
    route: '/reports/analytics-explorer',
    parameters: {
      type: 'object', properties: {
        view: { type: 'string', description: 'اسم المنظر مثل v_sales_invoices_full' },
      }, required: ['view'],
    },
    execute: async (args) => {
      const entry = getAnalyticsView(String(args.view ?? ''));
      if (!entry) return { error: `منظر غير معروف: ${String(args.view ?? '')}. استخدم analytics.list_views.` };
      if (!hasPerm(entry.permission)) return { error: `ليست لديك صلاحية عرض منظر ${entry.name}` };
      return {
        view: entry.name, labelAr: entry.labelAr, descriptionAr: entry.descriptionAr,
        domain: entry.domain, dateColumn: entry.dateColumn, operational: Boolean(entry.operational),
        columns: getStaticViewColumns(entry).map((c) => ({ name: c.name, kind: c.kind, type: c.type, labelAr: c.labelAr })),
      };
    },
  },
  {
    name: 'analytics.query',
    labelAr: 'استعلام تحليلي عام',
    descriptionAr: 'ينفّذ استعلاماً تحليلياً على أي منظر: أعمدة للعرض أو تجميع groupBy مع مقاييس measures (sum/avg/count/min/max) وفلاتر filters وعامل فترة fromDate/toDate وترتيب. يعيد الصفوف + العدد الكلي + المجاميع على كامل المجموعة المفلترة. المحذوف والملغي مخفيان افتراضياً. حد النتائج 200.',
    permission: 'reports.view',
    dangerLevel: 'read',
    route: '/reports/analytics-explorer',
    parameters: {
      type: 'object', properties: {
        view: { type: 'string' },
        columns: { type: 'array', items: { type: 'string' } },
        groupBy: { type: 'array', items: { type: 'string' } },
        measures: { type: 'array', items: { type: 'object', properties: { column: { type: 'string' }, agg: { type: 'string', enum: ['sum', 'avg', 'count', 'min', 'max'] } } } },
        filters: { type: 'array', items: { type: 'object', properties: { column: { type: 'string' }, op: { type: 'string', enum: OPS }, value: {} } } },
        fromDate: { type: 'string' }, toDate: { type: 'string' },
        includeDeleted: { type: 'boolean' }, includeCancelled: { type: 'boolean' },
        sort: { type: 'object', properties: { column: { type: 'string' }, dir: { type: 'string', enum: ['asc', 'desc'] } } },
        limit: { type: 'number' },
      }, required: ['view'],
    },
    execute: async (args, ctx) => runSpec(parseSpec(args), ctx),
  },
  {
    name: 'analytics.run_saved_query',
    labelAr: 'تشغيل استعلام محفوظ',
    descriptionAr: 'ينفّذ استعلاماً محفوظاً من الشاشة بالمعرف id أو الاسم name (الخاص بي أو المشترك مع شركتي). يعيد نفس شكل analytics.query مع بيانات المحفوظ.',
    permission: 'reports.view',
    dangerLevel: 'read',
    route: '/reports/analytics-explorer',
    parameters: {
      type: 'object', properties: {
        id: { type: 'string' }, name: { type: 'string' },
      },
    },
    execute: async (args, ctx) => {
      const id = typeof args.id === 'string' ? args.id : null;
      const name = typeof args.name === 'string' ? args.name : null;
      try {
        const all = await listSavedQueries(ctx.companyId, ctx.userId);
        const found = id ? all.find((r) => r.id === id)
          : name ? all.find((r) => r.name.toLowerCase() === name.trim().toLowerCase())
          : undefined;
        if (!found) return { error: 'الاستعلام المحفوظ غير موجود أو غير مشارك معك. اعرض قائمة المحفوظات من شاشة المستكشف التحليلي.' };
        const touched = await touchSavedQuery(ctx.companyId, ctx.userId, found.id);
        const spec: AnalyticsQuerySpec = { ...touched.spec, page: 1, pageSize: Math.min(200, Math.max(5, touched.spec.pageSize ?? 50)) };
        const out = await runSpec(spec, ctx);
        return { ...out, savedQuery: { id: found.id, name: found.name, view: found.viewName, runCount: touched.runCount + 1 } };
      } catch (e) {
        return { error: e instanceof Error ? e.message : 'فشل تشغيل الاستعلام المحفوظ' };
      }
    },
  },
];
