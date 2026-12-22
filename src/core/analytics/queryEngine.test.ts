import { describe, it, expect, vi } from 'vitest';

vi.mock('@/core/database/adapters', () => ({
  isElectronPg: vi.fn(() => false),
}));
import { ANALYTICS_CATALOG, getAnalyticsView, mergeDiscoveredColumns } from './catalog';
import { buildAnalyticsQueries, discoverViewColumns, executeAnalyticsQuery } from './queryEngine';
import { isElectronPg } from '@/core/database/adapters';
import type { AnalyticsQuerySpec, CatalogColumn } from './types';

const COMPANY = '11111111-1111-1111-1111-111111111111';
const entry = getAnalyticsView('v_sales_invoices_full')!;
const cols: CatalogColumn[] = entry.columns;

function build(spec: Partial<AnalyticsQuerySpec>) {
  return buildAnalyticsQueries(
    { view: 'v_sales_invoices_full', ...spec },
    entry,
    cols,
    COMPANY,
  );
}

describe('buildAnalyticsQueries — safety', () => {
  it('always binds company_id as $1 and hides deleted/cancelled by default', () => {
    const b = build({ columns: ['invoice_number', 'total_amount'] });
    expect(b.detailParams[0]).toBe(COMPANY);
    expect(b.detailSql).toContain('company_id = $1::uuid');
    expect(b.detailSql).toContain('is_deleted = false');
    expect(b.detailSql).toContain('is_cancelled = false');
    expect(b.detailSql).toContain('LIMIT');
  });

  it('includeDeleted/includeCancelled remove the default filters', () => {
    const b = build({ columns: ['invoice_number'], includeDeleted: true, includeCancelled: true });
    expect(b.detailSql).not.toContain('is_deleted');
    expect(b.detailSql).not.toContain('is_cancelled');
  });

  it('rejects unknown views, unknown columns and identifier injection', () => {
    expect(() => build({ view: 'v_nope', columns: ['id'] })).toThrowError(/غير معروف/);
    expect(() => build({ columns: ['secret_column'] })).toThrowError(/غير معروف/);
    expect(() => build({ columns: ['invoice_number"; DROP TABLE users; --'] })).toThrowError();
    expect(() => build({ columns: ['invoice_number'], sort: { column: 'total_amount', dir: 'desc' } })).toThrowError(/غير معروض/);
  });

  it('parameterizes filters, dates and IN lists (no value interpolation)', () => {
    const b = build({
      columns: ['invoice_number'],
      dateFrom: '2026-01-01', dateTo: '2026-01-31',
      filters: [
        { column: 'customer_name', op: 'contains', value: "x'; DROP" },
        { column: 'status', op: 'in', value: ['posted', 'paid'] },
        { column: 'total_amount', op: 'gt', value: 100 },
      ],
    });
    expect(b.detailSql).not.toContain('DROP');
    expect(b.detailSql).toContain('ILIKE');
    expect(b.detailSql).toContain('IN ($');
    expect(b.detailParams).toContain('2026-01-01');
    expect(b.detailParams).toContain(100);
    expect(b.detailParams.some((p) => String(p).includes('DROP'))).toBe(true); // as a bound param only
  });

  it('aggregate mode groups and totals over the full filtered set', () => {
    const b = build({
      groupBy: ['customer_name'],
      measures: [{ column: 'total_amount', agg: 'sum' }, { column: 'outstanding_amount', agg: 'sum' }],
    });
    expect(b.isAggregate).toBe(true);
    expect(b.detailSql).toContain('GROUP BY customer_name');
    expect(b.detailSql).toContain('SUM(total_amount)');
    expect(b.countSql).toContain('SELECT 1 FROM');
    expect(b.totalsSql).toContain('SUM(outstanding_amount)');
    expect(b.totalsSql).not.toContain('GROUP BY');
    expect(b.outputColumns).toEqual(['customer_name', 'total_amount', 'outstanding_amount']);
  });

  it('detail mode without columns throws', () => {
    expect(() => build({})).toThrowError(/عموداً واحداً/);
  });

  it('operational views never get deleted/cancelled predicates', () => {
    const opEntry = getAnalyticsView('v_monthly_sales_summary')!;
    const b = buildAnalyticsQueries(
      { view: opEntry.name, columns: ['customer_name', 'total_base'] },
      opEntry, opEntry.columns, COMPANY,
    );
    expect(b.detailSql).not.toContain('is_deleted');
  });
});

describe('executeAnalyticsQuery', () => {
  it('runs count + detail + totals and converts totals to numbers', async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const adapter = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        if (sql.includes('COUNT(*)::int AS __total')) return { success: true, rows: [{ __total: 42 }] };
        if (sql.includes('SUM(') && !sql.includes('GROUP BY')) return { success: true, rows: [{ total_amount: '1234.5' }] };
        return { success: true, rows: [{ invoice_number: 'INV-1', total_amount: '100' }] };
      }),
    };
    const res = await executeAnalyticsQuery(adapter, {
      view: 'v_sales_invoices_full', columns: ['invoice_number', 'total_amount'],
      measures: [{ column: 'total_amount', agg: 'sum' }], page: 2, pageSize: 10,
    }, COMPANY, cols);
    expect(res.totalCount).toBe(42);
    expect(res.rows).toHaveLength(1);
    expect(res.totals.total_amount).toBe(1234.5);
    expect(res.page).toBe(2);
    expect(calls).toHaveLength(3);
    expect(calls[1].params.slice(-2)).toEqual([10, 10]); // LIMIT/OFFSET page 2
  });

  it('surfaces adapter failures as AnalyticsQueryError', async () => {
    const adapter = { query: vi.fn(async () => ({ success: false, error: 'boom' })) };
    await expect(executeAnalyticsQuery(adapter, { view: 'v_sales_invoices_full', columns: ['invoice_number'] }, COMPANY, cols))
      .rejects.toThrowError(/boom/);
  });

  it('desktop branch rides analytics.execute and never touches the adapter (Phase-98)', async () => {
    const adapter = { query: vi.fn(async () => ({ success: true, rows: [] })) };
    const execute = vi.fn(async () => ({
      success: true,
      data: { rows: [{ invoice_number: 'INV-9', total_amount: '77' }], totalCount: 7, totalsRow: { total_amount: '539' } },
    }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { analytics: { execute } },
    });
    try {
      const res = await executeAnalyticsQuery(adapter, {
        view: 'v_sales_invoices_full', columns: ['invoice_number'],
        measures: [{ column: 'total_amount', agg: 'sum' }],
      }, COMPANY, cols);
      expect(res.totalCount).toBe(7);
      expect(res.rows).toHaveLength(1);
      expect(res.totals.total_amount).toBe(539);
      expect(adapter.query).not.toHaveBeenCalled();
      const payload = execute.mock.calls[0][0] as unknown as { detailParams: unknown[]; countParams: unknown[] };
      expect(payload.detailParams[0]).toBe(COMPANY);
      expect(payload.countParams[0]).toBe(COMPANY);
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });

  it('falls back to the static column snapshot for fully-discovered views', async () => {
    const adapter = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('AS __total')) return { success: true, rows: [{ __total: 1 }] };
        return { success: true, rows: [{ name: 'lead' }] };
      }),
    };
    const res = await executeAnalyticsQuery(adapter, { view: 'v_leads_full', columns: ['name'] }, COMPANY);
    expect(res.rows).toHaveLength(1);
    expect(res.totalCount).toBe(1);
  });
});

describe('catalog + discovery', () => {
  it('catalog covers all 66 views with unique names and permissions', () => {
    expect(ANALYTICS_CATALOG).toHaveLength(66);
    expect(new Set(ANALYTICS_CATALOG.map((v) => v.name)).size).toBe(66);
    for (const v of ANALYTICS_CATALOG) {
      expect(v.permission, v.name).toMatch(/^[a-z]+\.(view|create|edit)$/);
      expect(v.labelAr, v.name).toBeTruthy();
    }
  });

  it('mergeDiscoveredColumns prefers curated metadata', () => {
    const e = getAnalyticsView('v_sales_invoices_full')!;
    const merged = mergeDiscoveredColumns(e, [
      { name: 'total_amount', dataType: 'numeric' },
      { name: 'some_new_col', dataType: 'integer' },
      { name: 'doc_date', dataType: 'date' },
    ]);
    const total = merged.find((c) => c.name === 'total_amount')!;
    expect(total.kind).toBe('measure');
    expect(total.labelAr).toBe('الإجمالي');
    const n = merged.find((c) => c.name === 'some_new_col')!;
    expect(n.kind).toBe('measure');
    const d = merged.find((c) => c.name === 'doc_date')!;
    expect(d.type).toBe('date');
  });

  it('discoverViewColumns queries information_schema and merges', async () => {
    const adapter = {
      query: vi.fn(async () => ({
        success: true,
        rows: [
          { column_name: 'id', data_type: 'uuid' },
          { column_name: 'name', data_type: 'character varying' },
          { column_name: 'estimated_value', data_type: 'numeric' },
        ],
      })),
    };
    const colsFound = await discoverViewColumns(adapter, 'v_leads_full');
    expect(adapter.query.mock.calls[0][1]).toEqual(['v_leads_full']);
    expect(colsFound.map((c) => c.name)).toEqual(['id', 'name', 'estimated_value']);
    expect(colsFound.find((c) => c.name === 'estimated_value')!.kind).toBe('measure');
  });
});
