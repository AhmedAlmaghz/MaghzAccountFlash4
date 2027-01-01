import type { DbAdapter } from '@/core/database/adapters/types';
import { isElectronPg } from '@/core/database/adapters';
import { getAnalyticsView, getStaticViewColumns, mergeDiscoveredColumns } from './catalog';
import {
  AnalyticsQueryError,
  type AggregateFn,
  type AnalyticsQuerySpec,
  type AnalyticsResult,
  type AnalyticsViewEntry,
  type CatalogColumn,
} from './types';

/**
 * Safe analytics query engine.
 *
 * Security contract (mirrors sqlGuard for the AI layer):
 *  - the view must exist in ANALYTICS_CATALOG;
 *  - every identifier (column/sort/group) must be in the discovered+curated
 *    whitelist for that view — user text is NEVER used as an identifier;
 *  - every value is a bound $N parameter;
 *  - `company_id = $1` is always the first predicate with the session company.
 */

const IDENT_RE = /^[a-z_][a-z0-9_]*$/;
const AGG_SQL: Record<AggregateFn, (col: string) => string> = {
  sum: (c) => `COALESCE(SUM(${c}),0)`,
  avg: (c) => `COALESCE(AVG(${c}),0)`,
  count: (c) => `COUNT(${c})::int`,
  min: (c) => `MIN(${c})`,
  max: (c) => `MAX(${c})`,
};

export interface BuiltQueries {
  detailSql: string;
  detailParams: unknown[];
  countSql: string;
  countParams: unknown[];
  totalsSql: string | null;
  totalsParams: unknown[];
  outputColumns: string[];
  isAggregate: boolean;
}

function q(name: string): string {
  // Identifiers are validated against the whitelist + IDENT_RE before use,
  // so they are emitted UNQUOTED: the Electron/relay SQL guards extract
  // table names with a bare-identifier pattern and would miss quoted names
  // (Phase-4 finding — quoted views were denied on desktop).
  return name;
}

function assertColumn(name: string, whitelist: Map<string, CatalogColumn>, role: string): CatalogColumn {
  if (!IDENT_RE.test(name) || !whitelist.has(name)) {
    throw new AnalyticsQueryError('UNKNOWN_COLUMN', `عمود غير معروف في ${role}: ${name}`);
  }
  return whitelist.get(name)!;
}

function coerceValue(col: CatalogColumn, value: unknown): unknown {
  if (col.type === 'number' && typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (!Number.isFinite(n)) throw new AnalyticsQueryError('INVALID_FILTER_VALUE', `قيمة رقمية غير صالحة للعمود ${col.name}`);
    return n;
  }
  if (col.type === 'boolean' && typeof value === 'string') {
    return value === 'true' || value === '1';
  }
  return value;
}

/** Discover a view's real columns from information_schema and merge curation. */
export async function discoverViewColumns(
  adapter: Pick<DbAdapter, 'query'>,
  viewName: string,
): Promise<CatalogColumn[]> {
  const entry = getAnalyticsView(viewName);
  if (!entry) throw new AnalyticsQueryError('UNKNOWN_VIEW', `منظر غير معروف: ${viewName}`);
  // Phase-98: desktop guard blocks catalog reads, so discovery
  // resolves to the static snapshot (the try below did the same
  // via a denied query + catch).
  if (isElectronPg()) {
    const staticCols = getStaticViewColumns(entry);
    if (staticCols.length === 0) throw new AnalyticsQueryError('VIEW_NOT_FOUND', `المنظر غير موجود في قاعدة البيانات: ${viewName} (هل طُبّق migration 0019/0020؟)`);
    return staticCols;
  }
  try {
    const res = await adapter.query<{ column_name: string; data_type: string }>(
      `SELECT column_name, data_type FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`,
      [viewName],
    );
    if (res.success && (res.rows?.length ?? 0) > 0) {
      const discovered = res.rows!.map((r) => ({ name: r.column_name, dataType: r.data_type }));
      return mergeDiscoveredColumns(entry, discovered);
    }
  } catch { /* fall through to the static snapshot (Electron guard blocks catalog reads) */ }
  const staticCols = getStaticViewColumns(entry);
  if (staticCols.length === 0) throw new AnalyticsQueryError('VIEW_NOT_FOUND', `المنظر غير موجود في قاعدة البيانات: ${viewName} (هل طُبّق migration 0019/0020؟)`);
  return staticCols;
}

export function buildAnalyticsQueries(
  spec: AnalyticsQuerySpec,
  entry: AnalyticsViewEntry,
  availableColumns: CatalogColumn[],
  companyId: string,
): BuiltQueries {
  if (!companyId) throw new AnalyticsQueryError('NO_COMPANY', 'لا توجد شركة نشطة في الجلسة');
  if (!getAnalyticsView(spec.view) || spec.view !== entry.name) {
    throw new AnalyticsQueryError('UNKNOWN_VIEW', `منظر غير معروف: ${spec.view}`);
  }
  const whitelist = new Map(availableColumns.map((c) => [c.name, c]));
  const params: unknown[] = [companyId];
  const where: string[] = ['company_id = $1::uuid'];
  const nextParam = (v: unknown): number => { params.push(v); return params.length; };

  // Deleted/cancelled visibility (detail views only; operational aggregates
  // are already filtered inside the view).
  if (!entry.operational) {
    if (!spec.includeDeleted && whitelist.has('is_deleted')) where.push(`${q('is_deleted')} = false`);
    if (!spec.includeCancelled && whitelist.has('is_cancelled')) where.push(`${q('is_cancelled')} = false`);
  }

  // Date range on the catalog date column.
  if ((spec.dateFrom || spec.dateTo)) {
    if (!entry.dateColumn) throw new AnalyticsQueryError('DATE_NOT_SUPPORTED', `المنظر ${entry.name} لا يدعم فلتر التاريخ`);
    assertColumn(entry.dateColumn, whitelist, entry.name);
    if (spec.dateFrom) where.push(`${q(entry.dateColumn)}::date >= $${nextParam(spec.dateFrom)}::date`);
    if (spec.dateTo) where.push(`${q(entry.dateColumn)}::date <= $${nextParam(spec.dateTo)}::date`);
  }

  // User filters.
  for (const f of spec.filters ?? []) {
    const col = assertColumn(f.column, whitelist, entry.name);
    const c = q(f.column);
    switch (f.op) {
      case 'eq': where.push(`${c} = $${nextParam(coerceValue(col, f.value))}`); break;
      case 'neq': where.push(`${c} <> $${nextParam(coerceValue(col, f.value))}`); break;
      case 'gt': where.push(`${c} > $${nextParam(coerceValue(col, f.value))}`); break;
      case 'gte': where.push(`${c} >= $${nextParam(coerceValue(col, f.value))}`); break;
      case 'lt': where.push(`${c} < $${nextParam(coerceValue(col, f.value))}`); break;
      case 'lte': where.push(`${c} <= $${nextParam(coerceValue(col, f.value))}`); break;
      case 'contains': {
        const v = String(f.value ?? '').replace(/[%_\\]/g, (m) => `\\${m}`);
        where.push(`${c}::text ILIKE $${nextParam(`%${v}%`)}`);
        break;
      }
      case 'startsWith': {
        const v = String(f.value ?? '').replace(/[%_\\]/g, (m) => `\\${m}`);
        where.push(`${c}::text ILIKE $${nextParam(`${v}%`)}`);
        break;
      }
      case 'between': {
        const arr = Array.isArray(f.value) ? f.value : [];
        if (arr.length !== 2) throw new AnalyticsQueryError('INVALID_FILTER_VALUE', `عامل between يحتاج قيمتين للعمود ${col.name}`);
        where.push(`${c}::date BETWEEN $${nextParam(coerceValue(col, arr[0]))}::date AND $${nextParam(coerceValue(col, arr[1]))}::date`);
        break;
      }
      case 'in': {
        const arr = Array.isArray(f.value) ? f.value : [];
        if (arr.length === 0) throw new AnalyticsQueryError('INVALID_FILTER_VALUE', `عامل in يحتاج قيمة واحدة على الأقل للعمود ${col.name}`);
        const ph = arr.map((v) => `$${nextParam(coerceValue(col, v))}`).join(', ');
        where.push(`${c} IN (${ph})`);
        break;
      }
      case 'isNull': where.push(`${c} IS NULL`); break;
      case 'isNotNull': where.push(`${c} IS NOT NULL`); break;
      default: throw new AnalyticsQueryError('INVALID_OPERATOR', `عامل فلتر غير مدعوم: ${String(f.op)}`);
    }
  }

  const whereSql = where.join(' AND ');
  const viewSql = q(entry.name);
  const groupBy = spec.groupBy ?? [];
  const measures = spec.measures ?? [];
  const isAggregate = groupBy.length > 0 || measures.length > 0;

  for (const g of groupBy) assertColumn(g, whitelist, entry.name);
  const seenMeasures = new Set<string>();
  for (const m of measures) {
    assertColumn(m.column, whitelist, entry.name);
    if (seenMeasures.has(m.column)) throw new AnalyticsQueryError('DUPLICATE_MEASURE', `مقياس مكرر: ${m.column}`);
    seenMeasures.add(m.column);
  }

  let selectList: string;
  let outputColumns: string[];
  let groupSql = '';
  if (isAggregate) {
    const parts: string[] = groupBy.map((g) => `${q(g)} AS ${q(g)}`);
    for (const m of measures) parts.push(`${AGG_SQL[m.agg](q(m.column))} AS ${q(m.column)}`);
    if (measures.length === 0) parts.push(`COUNT(*)::int AS ${q('__count')}`);
    selectList = parts.join(', ');
    outputColumns = [...groupBy, ...measures.map((m) => m.column), ...(measures.length === 0 ? ['__count'] : [])];
    if (groupBy.length > 0) groupSql = ` GROUP BY ${groupBy.map(q).join(', ')}`;
  } else {
    const cols = spec.columns ?? [];
    if (cols.length === 0) throw new AnalyticsQueryError('NO_COLUMNS', 'اختر عموداً واحداً على الأقل للعرض: مرّر columns للعرض المباشر، أو groupBy+measures للتجميع (من المرة الأولى — بحثٌ بلا أعمدة نتيجته فارغة حتماً)');
    for (const c of cols) assertColumn(c, whitelist, entry.name);
    selectList = cols.map(q).join(', ');
    outputColumns = [...cols];
  }

  // Pagination (params appended after filter params, shared by count/totals copies).
  const page = Math.max(1, Math.floor(spec.page ?? 1));
  const pageSize = Math.min(500, Math.max(1, Math.floor(spec.pageSize ?? 50)));
  const limitParam = `$${params.length + 1}`;
  const offsetParam = `$${params.length + 2}`;
  const detailParams = [...params, pageSize, (page - 1) * pageSize];

  let orderSql = '';
  if (spec.sort) {
    if (!outputColumns.includes(spec.sort.column)) {
      throw new AnalyticsQueryError('INVALID_SORT', `الترتيب حسب عمود غير معروض: ${spec.sort.column}`);
    }
    orderSql = ` ORDER BY ${q(spec.sort.column)} ${spec.sort.dir === 'asc' ? 'ASC' : 'DESC'}`;
  } else if (isAggregate && groupBy.length > 0) {
    orderSql = ` ORDER BY ${q(groupBy[0])} ASC`;
  }

  const detailSql = `SELECT ${selectList} FROM ${viewSql} WHERE ${whereSql}${groupSql}${orderSql} LIMIT ${limitParam} OFFSET ${offsetParam}`;

  const countSql = isAggregate && groupBy.length > 0
    ? `SELECT COUNT(*)::int AS __total FROM (SELECT 1 FROM ${viewSql} WHERE ${whereSql}${groupSql}) _g`
    : `SELECT COUNT(*)::int AS __total FROM ${viewSql} WHERE ${whereSql}`;

  let totalsSql: string | null = null;
  if (measures.length > 0) {
    const tParts = measures.map((m) => `${AGG_SQL[m.agg](q(m.column))} AS ${q(m.column)}`);
    totalsSql = `SELECT ${tParts.join(', ')} FROM ${viewSql} WHERE ${whereSql}`;
  }

  return { detailSql, detailParams, countSql, countParams: params, totalsSql, totalsParams: params, outputColumns, isAggregate };
}

export async function executeAnalyticsQuery(
  adapter: Pick<DbAdapter, 'query'>,
  spec: AnalyticsQuerySpec,
  companyId: string,
  availableColumns?: CatalogColumn[],
): Promise<AnalyticsResult> {
  const entry = getAnalyticsView(spec.view);
  if (!entry) throw new AnalyticsQueryError('UNKNOWN_VIEW', `منظر غير معروف: ${spec.view}`);
  const provided = availableColumns && availableColumns.length > 0 ? availableColumns : entry.columns;
  const cols = provided.length > 0 ? provided : getStaticViewColumns(entry);
  if (cols.length === 0) {
    throw new AnalyticsQueryError('COLUMNS_NOT_DISCOVERED', `أعمدة المنظر ${entry.name} غير مكتشفة بعد — نفّذ discoverViewColumns أولاً`);
  }
  const built = buildAnalyticsQueries(spec, entry, cols, companyId);
  const page = Math.max(1, Math.floor(spec.page ?? 1));
  const pageSize = Math.min(500, Math.max(1, Math.floor(spec.pageSize ?? 50)));

  // Phase-98: typed handler on desktop — the main process
  // re-verifies params[0] === session company and authorizes
  // every built statement before executing.
  if (isElectronPg()) {
    const surface = typeof window !== 'undefined' ? window.electronDB?.analytics : undefined;
    if (!surface?.execute) throw new AnalyticsQueryError('QUERY_FAILED', 'RPC unavailable');
    const res = await surface.execute({
      detailSql: built.detailSql,
      detailParams: built.detailParams,
      countSql: built.countSql,
      countParams: built.countParams,
      totalsSql: built.totalsSql,
      totalsParams: built.totalsParams,
    });
    if (!res.success || !res.data) throw new AnalyticsQueryError('QUERY_FAILED', res.error || 'فشل تنفيذ الاستعلام');
    const totals: Record<string, number> = {};
    for (const [k, v] of Object.entries(res.data.totalsRow || {})) totals[k] = Number(v) || 0;
    return {
      view: entry.name,
      rows: (res.data.rows ?? []) as Record<string, unknown>[],
      outputColumns: built.outputColumns,
      totalCount: Number(res.data.totalCount ?? 0) || 0,
      totals,
      page,
      pageSize,
    };
  }
  {
    const countRes = await adapter.query<{ __total: number | string }>(built.countSql, built.countParams);
    if (!countRes.success) throw new AnalyticsQueryError('QUERY_FAILED', countRes.error || 'فشل عدّ النتائج');
    const detailRes = await adapter.query<Record<string, unknown>>(built.detailSql, built.detailParams);
    if (!detailRes.success) throw new AnalyticsQueryError('QUERY_FAILED', detailRes.error || 'فشل جلب البيانات');

    const totals: Record<string, number> = {};
    if (built.totalsSql) {
      const tRes = await adapter.query<Record<string, unknown>>(built.totalsSql, built.totalsParams);
      if (!tRes.success) throw new AnalyticsQueryError('QUERY_FAILED', tRes.error || 'فشل حساب المجاميع');
      const row = tRes.rows?.[0] ?? {};
      for (const [k, v] of Object.entries(row)) totals[k] = Number(v) || 0;
    }

    return {
      view: entry.name,
      rows: detailRes.rows ?? [],
      outputColumns: built.outputColumns,
      totalCount: Number(countRes.rows?.[0]?.__total ?? 0) || 0,
      totals,
      page,
      pageSize,
    };
  }
}
