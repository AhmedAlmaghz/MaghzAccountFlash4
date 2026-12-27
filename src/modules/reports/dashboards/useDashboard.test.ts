import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

vi.mock('@/core/database/adapters', () => ({
  getDbAdapter: vi.fn(),
  isElectronPg: vi.fn(() => false),
}));

vi.mock('@/modules/crm/api', () => ({
  crmApi: {
    getCrmDashboardKpis: vi.fn(async () => ({ success: true, data: {} })),
    getOpportunityStageBreakdown: vi.fn(async () => ({ success: true, data: [] })),
  },
}));

import { useDashboard, invalidateDashboardCache } from './useDashboard';
import { getDbAdapter } from '@/core/database/adapters';

const COMPANY_ID = '00000000-0000-0000-0000-000000000001';
const FILTERS = { period: 'month' as const, comparePrevious: false };

beforeEach(() => {
  vi.clearAllMocks();
  invalidateDashboardCache();
});

describe('useDashboard web-fallback error surfacing', () => {
  it('throws gateway failures into hook error instead of silent zeros', async () => {
    vi.mocked(getDbAdapter).mockResolvedValue({
      query: vi.fn(async () => ({ success: false, error: 'Cross-company access denied' })),
    } as never);
    const { result } = renderHook(() => useDashboard(COMPANY_ID, FILTERS));
    await waitFor(() => expect(result.current.error).toBe('Cross-company access denied'));
    expect(result.current.data).toBeNull();
    expect(result.current.isLoading).toBe(false);
  });

  it('resolves data on the happy path (guard wrapper is transparent)', async () => {
    vi.mocked(getDbAdapter).mockResolvedValue({
      query: vi.fn(async () => ({ success: true, rows: [] })),
    } as never);
    const { result } = renderHook(() => useDashboard(COMPANY_ID, FILTERS));
    await waitFor(() => expect(result.current.data).not.toBeNull());
    expect(result.current.error).toBeNull();
    expect(result.current.data!.current.totalRevenue).toBe(0);
  });

  it('expenses = COGS + operating expenses (not purchase invoices), revenue = posted net', async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('AS cogs') && sql.includes('AS opex')) {
        return { success: true, rows: [{ cogs: 250, opex: 100 }] };
      }
      if (!sql.includes('WITH') && sql.includes('AS revenue') && sql.includes('vat_amount')) {
        return { success: true, rows: [{ revenue: 1000 }] };
      }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue({ query } as never);
    const { result } = renderHook(() => useDashboard(COMPANY_ID, FILTERS));
    await waitFor(() => expect(result.current.data).not.toBeNull());
    const current = result.current.data!.current;
    expect(current.totalRevenue).toBe(1000);
    expect(current.totalExpenses).toBe(350);
    expect(current.netProfit).toBe(650);

    const sqls = query.mock.calls.map((c) => String(c[0]));
    const expensesSql = sqls.find((s) => s.includes('AS cogs') && s.includes('AS opex'));
    expect(expensesSql, 'expenses query issued').toBeDefined();
    // Cost of goods from posted sale lines at frozen unit_cost …
    expect(expensesSql).toContain('sales_invoice_lines');
    expect(expensesSql).toContain('unit_cost');
    // … plus posted journal legs on expense accounts, excluding the COGS account
    expect(expensesSql).toContain("a.type = 'expense'");
    expect(expensesSql).toContain('journal_entries');
    expect(expensesSql).toContain("function_key = 'default_cogs'");
    // Purchase invoices are no longer the expense source of the card
    expect(sqls.some((s) => /AS expenses/.test(s) && /FROM purchase_invoices/.test(s))).toBe(false);
  });
});
