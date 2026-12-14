/**
 * Analytics query contract — shared by the explorer screen, the custom
 * report builder, saved queries (DB) and the AI analytics tools.
 * A spec is plain JSON: it round-trips through saved_analytics_queries.spec.
 */

export type ColumnKind = 'dimension' | 'measure' | 'date' | 'id';
export type ColumnDataType = 'string' | 'number' | 'date' | 'boolean';

export interface CatalogColumn {
  name: string;
  kind: ColumnKind;
  type: ColumnDataType;
  labelAr: string;
  labelEn: string;
}

export type AnalyticsDomain =
  | 'sales' | 'purchases' | 'accounting' | 'inventory' | 'parties'
  | 'hr' | 'pos' | 'manufacturing' | 'crm' | 'settings';

export interface AnalyticsViewEntry {
  /** SQL view name, e.g. v_sales_invoices_full */
  name: string;
  domain: AnalyticsDomain;
  /** RBAC permission required to query this view (in addition to reports.view). */
  permission: string;
  labelAr: string;
  labelEn: string;
  /** Arabic description — shown in UI and fed to the AI agent (Phase 4). */
  descriptionAr: string;
  /** Column the date-range filter applies to; null = no date filter offered. */
  dateColumn: string | null;
  /**
   * Operational aggregates (0020) are pre-filtered to financially-effective
   * rows inside the view; the includeDeleted/includeCancelled toggles do not
   * apply to them.
   */
  operational?: boolean;
  /** Curated key columns. Empty = fully discovered from information_schema at runtime. */
  columns: CatalogColumn[];
}

export type FilterOp =
  | 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte'
  | 'contains' | 'startsWith' | 'between' | 'in' | 'isNull' | 'isNotNull';

export interface AnalyticsFilter {
  column: string;
  op: FilterOp;
  /** Scalar for single-value ops; number[]/string[] for `in`; [from,to] for between. */
  value?: string | number | boolean | Array<string | number>;
}

export type AggregateFn = 'sum' | 'avg' | 'count' | 'min' | 'max';

export interface AnalyticsMeasure {
  column: string;
  agg: AggregateFn;
}

export interface AnalyticsQuerySpec {
  view: string;
  /** Detail columns to project (detail mode). Ignored in aggregate mode. */
  columns?: string[];
  groupBy?: string[];
  measures?: AnalyticsMeasure[];
  filters?: AnalyticsFilter[];
  /** Applied to the view's catalog dateColumn. ISO dates yyyy-mm-dd. */
  dateFrom?: string | null;
  dateTo?: string | null;
  /** Default false: soft-deleted rows hidden. Requires audit permission when true. */
  includeDeleted?: boolean;
  /** Default false: cancelled rows hidden. */
  includeCancelled?: boolean;
  sort?: { column: string; dir: 'asc' | 'desc' } | null;
  page?: number;
  pageSize?: number;
}

export interface AnalyticsResult {
  view: string;
  rows: Record<string, unknown>[];
  /** Column names actually projected (detail) or grouped+measured (aggregate). */
  outputColumns: string[];
  /** Total matching rows (before pagination) and, in aggregate mode, group count. */
  totalCount: number;
  /** Measure totals over the FULL filtered set (not just the page). */
  totals: Record<string, number>;
  page: number;
  pageSize: number;
}

export class AnalyticsQueryError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'AnalyticsQueryError';
    this.code = code;
  }
}
