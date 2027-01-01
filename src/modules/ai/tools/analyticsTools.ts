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

/**
 * Tolerant pre-normalization for analytics args. Live-session audit
 * (2027-01-01, SRT-0007 Q4 sales): the model repeatedly invented plausible
 * but wrong shapes — `viewName` for describe_view, a nested
 * `spec:{view,filters:[{field,operator}],measures:[strings]}` for query —
 * and each guess burned a round-trip (then the model gave up answering
 * from thin air). Accept the common dialects and normalize to the flat
 * contract parseSpec understands; unknown leftovers are ignored by
 * parseSpec exactly as before.
 */
/** Operator dialects models actually emit → the engine's FilterOp vocabulary. */
const OP_ALIASES: Record<string, string> = {
  like: 'contains', equals: 'eq', equal: 'eq', '=': 'eq', '==': 'eq',
  '!=': 'neq', '<>': 'neq', '>': 'gt', '>=': 'gte', '<': 'lt', '<=': 'lte',
  isnull: 'isNull', isnotnull: 'isNotNull', notnull: 'isNotNull',
  startswith: 'startsWith', inlist: 'in',
};

export function normalizeAnalyticsArgs(args: Record<string, unknown>): Record<string, unknown> {
  const nested = (args.spec && typeof args.spec === 'object' && !Array.isArray(args.spec))
    ? (args.spec as Record<string, unknown>)
    : {};
  const src: Record<string, unknown> = { ...nested, ...args };
  delete src.spec;
  if (!src.view && typeof src.viewName === 'string' && src.viewName) src.view = src.viewName;
  if (!src.fromDate && typeof src.dateFrom === 'string') src.fromDate = src.dateFrom;
  if (!src.fromDate && typeof src.from === 'string') src.fromDate = src.from;
  if (!src.toDate && typeof src.dateTo === 'string') src.toDate = src.dateTo;
  if (!src.toDate && typeof src.to === 'string') src.toDate = src.to;
  if (!src.groupBy) {
    const gb = src.group_by ?? src.groupby ?? src.group;
    if (Array.isArray(gb)) src.groupBy = gb;
  }
  if (Array.isArray(src.filters)) {
    src.filters = src.filters.map((f) => {
      if (!f || typeof f !== 'object') return f;
      const rec = f as Record<string, unknown>;
      const rawOp = String(rec.op ?? rec.operator ?? rec.operation ?? 'eq').trim();
      return {
        ...rec,
        column: rec.column ?? rec.field,
        op: OP_ALIASES[rawOp.toLowerCase()] ?? rawOp,
      };
    });
  }
  if (Array.isArray(src.measures)) {
    src.measures = src.measures.map((m) => {
      if (typeof m === 'string') return { column: m, agg: 'sum' };
      if (m && typeof m === 'object') {
        const rec = m as Record<string, unknown>;
        const rawAgg = String(rec.agg ?? rec.aggregate ?? rec.func ?? rec.function ?? 'sum').toLowerCase();
        return { ...rec, column: rec.column ?? rec.field, agg: rawAgg };
      }
      return m;
    });
  }
  if (Array.isArray(src.columns)) {
    src.columns = src.columns.map((c) => {
      if (c && typeof c === 'object') {
        const rec = c as Record<string, unknown>;
        return String(rec.column ?? rec.field ?? rec.name ?? '');
      }
      return c;
    });
  }
  if (src.sort && typeof src.sort === 'object' && !Array.isArray(src.sort)) {
    const sort = { ...(src.sort as Record<string, unknown>) };
    if (!sort.column && typeof sort.field === 'string') sort.column = sort.field;
    src.sort = sort;
  }
  // analytics.multi_query: each section item speaks the same dialect.
  if (Array.isArray(src.queries)) {
    src.queries = src.queries.map((q) => (
      q && typeof q === 'object' && !Array.isArray(q)
        ? normalizeAnalyticsArgs(q as Record<string, unknown>)
        : q
    ));
  }
  return src;
}

/** Local YYYY-MM-DD for a Date/ISO value (month buckets must read as their
 *  local calendar month, never the UTC-shifted previous day). */
function localYmd(v: unknown): string | null {
  const d = v instanceof Date ? v : (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v) ? new Date(v) : null);
  if (!d || Number.isNaN(d.getTime())) return null;
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}

export function parseSpec(rawArgs: Record<string, unknown>, limitCap = 200): AnalyticsQuerySpec {
  // Single choke point: every spec consumer (query/compare/multi/saved)
  // inherits dialect tolerance — nested `spec`, `field/operator` filters,
  // string measures — without each call site remembering to normalize.
  const args = normalizeAnalyticsArgs(rawArgs);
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

export async function runAnalyticsSpec(spec: AnalyticsQuerySpec, ctx: { companyId: string; userId: string }) {
  const entry = getAnalyticsView(spec.view);
  if (!entry) {
    return {
      error: spec.view
        ? `منظر غير معروف: ${spec.view}. استخدم analytics.list_views لاكتشاف المناظر.`
        : 'الحقل view مطلوب باسم المنظر (مثال v_sales_invoice_lines_full) ومرّر الوسائط مسطحة لا متداخلة داخل spec: {view, columns? أو groupBy+measures, filters?[{column,op,value}], fromDate?, toDate?}.​',
    };
  }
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
    // Date-kind columns (period_month, doc_date…) render as LOCAL YYYY-MM-DD
    // so month buckets read as their calendar month — raw ISO instants
    // (2026-09-30T21:00Z for October in UTC+3) made the model drop/mislabel
    // whole months in the 2027-01-01 session audit.
    const dateCols = new Set(cols.filter((c) => c.kind === 'date').map((c) => c.name));
    return {
      view: res.view,
      count: res.totalCount,
      totals: res.totals,
      columns: res.outputColumns,
      rows: res.rows.map((row) => {
        const normalized = normalizeRow(row);
        for (const key of Object.keys(normalized)) {
          if (!dateCols.has(key)) continue;
          const formatted = localYmd(normalized[key]);
          if (formatted) normalized[key] = formatted;
        }
        return normalized;
      }),
      ...(warning ? { warning } : {}),
    };
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'فشل تنفيذ الاستعلام التحليلي' };
  }
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Shift an ISO date by whole days (UTC noon avoids DST edge cases). */
function shiftIsoDate(iso: string, deltaDays: number): string | null {
  if (!ISO_DATE_RE.test(iso)) return null;
  const d = new Date(`${iso}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

function daySpan(fromIso: string, toIso: string): number | null {
  const a = Date.parse(`${fromIso}T12:00:00Z`);
  const b = Date.parse(`${toIso}T12:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return Math.round((b - a) / 86_400_000) + 1;
}

interface ComparePeriods {
  aFrom: string | null; aTo: string | null;
  bFrom: string | null; bTo: string | null;
}

/**
 * Resolve the two comparison windows: explicit periodA/periodB win; else the
 * primary fromDate/toDate plus the equal-length window right before it.
 */
function resolveComparePeriods(args: Record<string, unknown>): ComparePeriods {
  const str = (k: string) => (typeof args[k] === 'string' && ISO_DATE_RE.test(args[k] as string) ? (args[k] as string) : null);
  const aFrom = str('fromA') ?? str('fromDate');
  const aTo = str('toA') ?? str('toDate');
  let bFrom = str('fromB');
  let bTo = str('toB');
  if ((!bFrom || !bTo) && aFrom && aTo) {
    const span = daySpan(aFrom, aTo);
    if (span && span > 0) {
      bTo = shiftIsoDate(aFrom, -1);
      bFrom = bTo ? shiftIsoDate(bTo, -(span - 1)) : null;
    }
  }
  return { aFrom, aTo, bFrom, bTo };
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
    normalizeArgs: normalizeAnalyticsArgs,
    execute: async (args) => {
      const a = normalizeAnalyticsArgs(args);
      const entry = getAnalyticsView(String(a.view ?? ''));
      if (!entry) return { error: `منظر غير معروف: ${String(a.view ?? '')}. استخدم analytics.list_views.` };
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
    normalizeArgs: normalizeAnalyticsArgs,
    execute: async (args, ctx) => runAnalyticsSpec(parseSpec(args), ctx),
  },
  {
    name: 'analytics.compare',
    labelAr: 'مقارنة فترتين',
    descriptionAr: 'ينفّذ نفس الاستعلام التحليلي على فترتين ويعيد صفوفاً مدمجة لكل مجموعة (groupBy) مع قيم الفترتين والتغير %: الحقول <measure>_a للحالية و<measure>_b للسابقة و<measure>_deltaPct لنسبة التغير. حدّد fromDate/toDate للفترة الحالية فيُحسب السابق تلقائياً بنفس الطول، أو حدّد fromA/toA وfromB/toB صراحة. الأفضل للأسئلة مثل "قارن مبيعات هذا الشهر بالشهر الماضي حسب العميل". بلا groupBy يقارن إجمالياً واحداً.',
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
        fromA: { type: 'string' }, toA: { type: 'string' },
        fromB: { type: 'string' }, toB: { type: 'string' },
        limit: { type: 'number' },
      }, required: ['view'],
    },
    normalizeArgs: normalizeAnalyticsArgs,
    execute: async (args, ctx) => {
      const normalized = normalizeAnalyticsArgs(args);
      const periods = resolveComparePeriods(normalized);
      if (!periods.aFrom || !periods.aTo || !periods.bFrom || !periods.bTo) {
        return { error: 'حدّد فترة المقارنة: fromDate/toDate (YYYY-MM-DD) للفترة الحالية — تُحسب السابقة تلقائياً بنفس الطول — أو fromA/toA وfromB/toB معاً.' };
      }
      const base = parseSpec(normalized);
      const groupBy = base.groupBy ?? [];
      const measures = base.measures ?? [];
      const runPeriod = (from: string, to: string) =>
        runAnalyticsSpec({ ...base, dateFrom: from, dateTo: to }, ctx);
      const [resA, resB] = await Promise.all([runPeriod(periods.aFrom, periods.aTo), runPeriod(periods.bFrom, periods.bTo)]);
      if ('error' in resA && resA.error) return resA;
      if ('error' in resB && resB.error) return resB;
      const rowsA = (('rows' in resA ? resA.rows : []) ?? []) as Array<Record<string, unknown>>;
      const rowsB = (('rows' in resB ? resB.rows : []) ?? []) as Array<Record<string, unknown>>;
      const keyOf = (row: Record<string, unknown>) => groupBy.map((g) => String(row[g] ?? '')).join('\u0001');
      const merged = new Map<string, Record<string, unknown>>();
      const ensure = (row: Record<string, unknown>) => {
        const k = keyOf(row);
        let out = merged.get(k);
        if (!out) {
          out = {};
          for (const g of groupBy) out[g] = row[g] ?? null;
          merged.set(k, out);
        }
        return out;
      };
      const num = (row: Record<string, unknown>, col: string) => {
        const n = Number(row[col]);
        return Number.isFinite(n) ? n : 0;
      };
      for (const m of measures) {
        for (const row of rowsA) ensure(row)[`${m.column}_a`] = num(row, m.column);
        for (const row of rowsB) ensure(row)[`${m.column}_b`] = num(row, m.column);
      }
      if (measures.length === 0) {
        // No measures: plain rows of A annotated with B presence by group.
        for (const row of rowsA) ensure(row);
        for (const row of rowsB) ensure(row);
      }
      const rows = [...merged.values()].map((row) => {
        const out: Record<string, unknown> = { ...row };
        for (const m of measures) {
          const a = typeof row[`${m.column}_a`] === 'number' ? (row[`${m.column}_a`] as number) : 0;
          const b = typeof row[`${m.column}_b`] === 'number' ? (row[`${m.column}_b`] as number) : 0;
          out[`${m.column}_a`] = a;
          out[`${m.column}_b`] = b;
          out[`${m.column}_deltaPct`] = b === 0 ? null : Math.round(((a - b) / Math.abs(b)) * 1000) / 10;
        }
        return out;
      });
      // Stable, useful order: biggest absolute current value first.
      const firstMeasure = measures[0]?.column;
      if (firstMeasure) {
        rows.sort((x, y) => Math.abs(Number(y[`${firstMeasure}_a`] ?? 0)) - Math.abs(Number(x[`${firstMeasure}_a`] ?? 0)));
      }
      return {
        view: (('view' in resA ? resA.view : undefined) as string | undefined) ?? base.view,
        periodA: { from: periods.aFrom, to: periods.aTo },
        periodB: { from: periods.bFrom, to: periods.bTo },
        groupBy,
        measures: measures.map((m) => ({ column: m.column, agg: m.agg })),
        count: rows.length,
        rows,
      };
    },
  },
  {
    name: 'analytics.multi_query',
    labelAr: 'تقرير متعدد الأقسام',
    descriptionAr: 'ينفّذ حتى 6 استعلامات تحليلية متوازية في استدعاء واحد ويعيد أقساماً مسمّاة — للتقارير المعقدة والمتداخلة (مثلاً: ملخص مبيعات + أفضل العملاء + أعمار الذمم + مخزون راكد في تقرير واحد). كل قسم بنفس شكل analytics.query (rows/count/totals) مع label اختياري. فشل قسم لا يُفشل الباقي (يظهر error داخله). هذا هو طريق التقرير المركّب بدل استدعاءات متسلسلة بطيئة.',
    permission: 'reports.view',
    dangerLevel: 'read',
    route: '/reports/analytics-explorer',
    parameters: {
      type: 'object', properties: {
        queries: {
          type: 'array',
          items: {
            type: 'object', properties: {
              label: { type: 'string' },
              view: { type: 'string' },
              columns: { type: 'array', items: { type: 'string' } },
              groupBy: { type: 'array', items: { type: 'string' } },
              measures: { type: 'array', items: { type: 'object', properties: { column: { type: 'string' }, agg: { type: 'string', enum: ['sum', 'avg', 'count', 'min', 'max'] } } } },
              filters: { type: 'array', items: { type: 'object', properties: { column: { type: 'string' }, op: { type: 'string', enum: OPS }, value: {} } } },
              fromDate: { type: 'string' }, toDate: { type: 'string' },
              sort: { type: 'object', properties: { column: { type: 'string' }, dir: { type: 'string', enum: ['asc', 'desc'] } } },
              limit: { type: 'number' },
            }, required: ['view'],
          },
        },
      }, required: ['queries'],
    },
    normalizeArgs: normalizeAnalyticsArgs,
    execute: async (args, ctx) => {
      const queriesRaw = Array.isArray(args.queries) ? args.queries : [];
      const queries = queriesRaw.filter(
        (q): q is Record<string, unknown> => typeof q === 'object' && q !== null,
      ).slice(0, 6);
      if (queries.length === 0) return { error: 'مرّر queries: مصفوفة من 1 إلى 6 استعلامات، كل منها بالشكل نفسه لأداة analytics.query.' };
      const sections = await Promise.all(queries.map(async (rawQ, idx) => {
        const q = normalizeAnalyticsArgs(rawQ);
        const label = typeof q.label === 'string' && q.label.trim() ? q.label.trim() : `قسم ${idx + 1}`;
        try {
          const res = await runAnalyticsSpec(parseSpec(q), ctx);
          if (!('rows' in res)) {
            return { label, view: String(q.view ?? ''), error: 'error' in res ? res.error : 'فشل القسم', rows: [] };
          }
          return {
            label,
            view: res.view as string,
            count: res.count as number,
            totals: res.totals,
            columns: res.columns,
            rows: res.rows,
          };
        } catch (e) {
          return { label, view: String(q.view ?? ''), error: e instanceof Error ? e.message : 'فشل القسم', rows: [] };
        }
      }));
      return { sections, count: sections.length };
    },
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
        const out = await runAnalyticsSpec(spec, ctx);
        return { ...out, savedQuery: { id: found.id, name: found.name, view: found.viewName, runCount: touched.runCount + 1 } };
      } catch (e) {
        return { error: e instanceof Error ? e.message : 'فشل تشغيل الاستعلام المحفوظ' };
      }
    },
  },
];
