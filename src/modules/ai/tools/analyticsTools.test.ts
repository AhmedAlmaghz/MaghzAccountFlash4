import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/core/database/adapters', () => ({
  getDbAdapter: vi.fn(),
  isElectronPg: vi.fn(() => false),
}));

import { analyticsTools, normalizeAnalyticsArgs, parseSpec } from './analyticsTools';
import { validateToolArgs } from '../engine/argValidator';
import { getDbAdapter } from '@/core/database/adapters';
import { useAuthStore } from '@/modules/auth/store';
import { ANALYTICS_CATALOG } from '@/core/analytics';
import type { ToolContext } from '../types';

const ctx: ToolContext = {
  companyId: '00000000-0000-0000-0000-000000000001',
  userId: '00000000-0000-0000-0000-000000000002',
};

function findTool(name: string) {
  return analyticsTools.find((t) => t.name === name);
}

function setRole(role: string) {
  useAuthStore.setState({
    user: { id: ctx.userId, role } as never,
    permissions: [] as never,
  });
}

function mockAdapter() {
  vi.mocked(getDbAdapter).mockResolvedValue({
    query: vi.fn(async (sql: string) => {
      const s = String(sql);
      if (s.includes('saved_analytics_queries')) {
        if (/^\s*UPDATE saved_analytics_queries/i.test(s)) return { success: true, rows: [] };
        return {
          success: true,
          rows: [{
            id: 'saved-1', company_id: ctx.companyId, owner_user_id: ctx.userId,
            name: 'مبيعاتي', description: null, view_name: 'v_sales_invoices_full',
            spec: { view: 'v_sales_invoices_full', columns: ['invoice_number', 'total_amount'], pageSize: 50 },
            is_shared: false, is_favorite: true, run_count: 3, last_run_at: null,
            created_at: '2026-01-01', updated_at: '2026-01-01',
          }],
        };
      }
      if (s.includes('AS __total')) return { success: true, rows: [{ __total: 2 }] };
      if (s.includes('SUM(') && !s.includes('GROUP BY')) return { success: true, rows: [{ total_amount: '1500' }] };
      return { success: true, rows: [{ invoice_number: 'INV-1', total_amount: '1000', customer_name: 'Cust' }] };
    }),
  } as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  setRole('super_admin');
  mockAdapter();
});

describe('analytics.list_views', () => {
  it('lists only permitted views and filters by domain', async () => {
    const tool = findTool('analytics.list_views')!;
    const all = (await tool.execute({}, ctx)) as { count: number; views: Array<{ name: string }> };
    expect(all.count).toBe(ANALYTICS_CATALOG.length);
    const sales = (await tool.execute({ domain: 'sales' }, ctx)) as { views: Array<{ name: string; domain: string }> };
    expect(sales.views.length).toBeGreaterThan(0);
    expect(sales.views.every((v) => v.domain === 'sales')).toBe(true);
  });
});

describe('analytics.describe_view', () => {
  it('returns real columns incl. pagination of a fully-discovered view', async () => {
    const tool = findTool('analytics.describe_view')!;
    const res = (await tool.execute({ view: 'v_leads_full' }, ctx)) as { columns: Array<{ name: string; kind: string }> };
    expect(res.columns.some((c) => c.name === 'estimated_value' && c.kind === 'measure')).toBe(true);
    const bad = (await tool.execute({ view: 'v_nope' }, ctx)) as { error: string };
    expect(bad.error).toContain('غير معروف');
  });

  it('denies views outside the caller permission (viewer has no hr.view)', async () => {
    setRole('viewer');
    const tool = findTool('analytics.describe_view')!;
    const res = (await tool.execute({ view: 'v_employees_full' }, ctx)) as { error: string };
    expect(res.error).toContain('صلاحية');
  });
});

describe('analytics.query', () => {
  it('executes through the guard with tenant predicate and normalizes numbers', async () => {
    const tool = findTool('analytics.query')!;
    const res = (await tool.execute({
      view: 'v_sales_invoices_full',
      columns: ['invoice_number', 'total_amount'],
      filters: [{ column: 'status', op: 'eq', value: 'posted' }],
      fromDate: '2026-01-01',
    }, ctx)) as { rows: Array<Record<string, unknown>>; count: number };
    expect(res.count).toBe(2);
    expect(res.rows[0].total_amount).toBe(1000);
    const adapter = await vi.mocked(getDbAdapter)();
    const sqls = vi.mocked(adapter.query).mock.calls.map((c) => String(c[0]));
    expect(sqls.some((s) => s.includes('FROM v_sales_invoices_full'))).toBe(true);
    expect(sqls.some((s) => s.includes('company_id = $1'))).toBe(true);
    expect(sqls.some((s) => s.includes('is_deleted = false'))).toBe(true);
  });

  it('rejects unknown columns instead of interpolating them', async () => {
    const tool = findTool('analytics.query')!;
    const res = (await tool.execute({ view: 'v_sales_invoices_full', columns: ['evil_column'] }, ctx)) as { error: string };
    expect(res.error).toBeTruthy();
  });

  it('ignores includeDeleted without audit permission and warns', async () => {
    setRole('viewer'); // sales.view via fallback, but no audit permissions
    const tool = findTool('analytics.query')!;
    const res = (await tool.execute({
      view: 'v_sales_invoices_full', columns: ['invoice_number'], includeDeleted: true,
    }, ctx)) as { warning?: string };
    expect(res.warning).toContain('includeDeleted');
  });
});

describe('dialect normalization (2027-01-01 session audit)', () => {
  it('folds viewName / nested spec / field-operator dialects BEFORE the schema gate', () => {
    const describe = findTool('analytics.describe_view')!;
    // The exact shape the model emitted live: {viewName: '...'}.
    const normalizedDescribe = normalizeAnalyticsArgs({ viewName: 'v_sales_invoice_lines_full' });
    expect(validateToolArgs(describe.parameters, normalizedDescribe)).toEqual([]);

    const query = findTool('analytics.query')!;
    const nested = {
      spec: {
        view: 'v_monthly_sales_by_product',
        filters: [{ field: 'product_name_ar', operator: 'like', value: 'تمر محشي' }],
        groupBy: ['period_month'],
        measures: ['qty_base'],
      },
    };
    const normalizedQuery = normalizeAnalyticsArgs(nested);
    expect(validateToolArgs(query.parameters, normalizedQuery)).toEqual([]);
    const spec = parseSpec(nested);
    expect(spec.view).toBe('v_monthly_sales_by_product');
    expect(spec.filters).toEqual([{ column: 'product_name_ar', op: 'contains', value: 'تمر محشي' }]);
    expect(spec.measures).toEqual([{ column: 'qty_base', agg: 'sum' }]);
    expect(spec.groupBy).toEqual(['period_month']);
  });

  it('describe_view executes with the viewName dialect', async () => {
    const tool = findTool('analytics.describe_view')!;
    const res = (await tool.execute({ viewName: 'v_leads_full' }, ctx)) as { view?: string; error?: string };
    expect(res.error).toBeUndefined();
    expect(res.view).toBe('v_leads_full');
  });

  it('query executes with the nested-spec dialect', async () => {
    const tool = findTool('analytics.query')!;
    const res = (await tool.execute({
      spec: {
        view: 'v_sales_invoices_full',
        columns: ['invoice_number', 'total_amount'],
        filters: [{ field: 'status', operator: 'equals', value: 'posted' }],
      },
    }, ctx)) as { rows?: Array<Record<string, unknown>>; count?: number; error?: string };
    expect(res.error).toBeUndefined();
    expect(res.count).toBe(2);
  });

  it('renders date-kind columns as LOCAL YYYY-MM-DD (month buckets keep their calendar month)', async () => {
    // October bucket in UTC+3 arrives as the instant 2026-09-30T21:00Z —
    // the raw ISO string made the live model drop December entirely.
    vi.mocked(getDbAdapter).mockResolvedValue({
      query: vi.fn(async (sql: string) => {
        const s = String(sql);
        if (s.includes('AS __total')) return { success: true, rows: [{ __total: 1 }] };
        if (s.includes('SUM(') && !s.includes('GROUP BY')) return { success: true, rows: [{ total_amount: '1500' }] };
        return { success: true, rows: [{ doc_date: '2026-09-30T21:00:00.000Z' }] };
      }),
    } as never);
    const tool = findTool('analytics.query')!;
    const res = (await tool.execute({ view: 'v_sales_invoices_full', columns: ['doc_date'] }, ctx)) as {
      rows: Array<Record<string, unknown>>; error?: string;
    };
    expect(res.error).toBeUndefined();
    const d = new Date('2026-09-30T21:00:00.000Z');
    const expected = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    expect(res.rows[0].doc_date).toBe(expected);
    expect(String(res.rows[0].doc_date)).not.toContain('T21:00');
  });
});

describe('analytics.run_saved_query', () => {
  it('runs a saved spec by name and reports run metadata', async () => {
    const tool = findTool('analytics.run_saved_query')!;
    const res = (await tool.execute({ name: 'مبيعاتي' }, ctx)) as {
      error?: string; savedQuery?: { name: string; runCount: number }; count?: number;
    };
    expect(res.error).toBeUndefined();
    expect(res.savedQuery?.name).toBe('مبيعاتي');
    expect(res.savedQuery?.runCount).toBe(4);
    expect(res.count).toBe(2);
  });

  it('errors when the saved query is not found or not shared', async () => {
    const tool = findTool('analytics.run_saved_query')!;
    const res = (await tool.execute({ name: 'غير موجود' }, ctx)) as { error: string };
    expect(res.error).toContain('غير موجود');
  });
});
