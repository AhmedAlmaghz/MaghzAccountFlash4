import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/core/database/adapters', () => ({
  getDbAdapter: vi.fn(),
  isElectronPg: vi.fn(() => false),
}));

import { analyticsTools } from './analyticsTools';
import { getDbAdapter } from '@/core/database/adapters';
import { useAuthStore } from '@/modules/auth/store';
import type { ToolContext } from '../types';

const ctx: ToolContext = {
  companyId: '00000000-0000-0000-0000-000000000001',
  userId: '00000000-0000-0000-0000-000000000002',
};

function findTool(name: string) {
  return analyticsTools.find((t) => t.name === name);
}

/** Period-aware adapter: December (current) vs November (previous) figures. */
function mockAdapter() {
  vi.mocked(getDbAdapter).mockResolvedValue({
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      const s = String(sql);
      const joined = (params ?? []).join(' ');
      const isDec = joined.includes('2026-12');
      if (s.includes('AS __total')) return { success: true, rows: [{ __total: 2 }] };
      if (s.includes('SUM(') && !s.includes('GROUP BY')) {
        return { success: true, rows: [{ total_amount: isDec ? '1500' : '1300' }] };
      }
      if (s.includes('GROUP BY')) {
        return {
          success: true,
          rows: isDec
            ? [
                { customer_name: 'أحمد', total_amount: '1000' },
                { customer_name: 'خالد', total_amount: '500' },
              ]
            : [
                { customer_name: 'أحمد', total_amount: '800' },
                { customer_name: 'خالد', total_amount: '500' },
              ],
        };
      }
      return { success: true, rows: [{ month: '2026-12', total_amount: '1500' }] };
    }),
  } as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({
    user: { id: ctx.userId, role: 'super_admin' } as never,
    permissions: [] as never,
  });
  mockAdapter();
});

describe('analytics.compare', () => {
  it('merges two periods per group with delta % (previous auto-computed)', async () => {
    const tool = findTool('analytics.compare')!;
    const res = (await tool.execute({
      view: 'v_sales_invoices_full',
      groupBy: ['customer_name'],
      measures: [{ column: 'total_amount', agg: 'sum' }],
      fromDate: '2026-12-01',
      toDate: '2026-12-31',
    }, ctx)) as {
      error?: string;
      periodB: { from: string; to: string };
      rows: Array<Record<string, unknown>>;
    };
    expect(res.error).toBeUndefined();
    // Equal-length previous window: 31 days ending the day before Dec 1.
    expect(res.periodB).toEqual({ from: '2026-10-31', to: '2026-11-30' });
    const ahmed = res.rows.find((r) => r.customer_name === 'أحمد')!;
    expect(ahmed.total_amount_a).toBe(1000);
    expect(ahmed.total_amount_b).toBe(800);
    expect(ahmed.total_amount_deltaPct).toBe(25);
    const khaled = res.rows.find((r) => r.customer_name === 'خالد')!;
    expect(khaled.total_amount_deltaPct).toBe(0);
  });

  it('errors clearly when no period can be resolved', async () => {
    const tool = findTool('analytics.compare')!;
    const res = (await tool.execute({ view: 'v_sales_invoices_full' }, ctx)) as { error?: string };
    expect(res.error).toContain('فترة المقارنة');
  });
});

describe('analytics.multi_query', () => {
  it('runs sections in parallel and isolates a failing section', async () => {
    const tool = findTool('analytics.multi_query')!;
    const res = (await tool.execute({
      queries: [
        { label: 'المبيعات', view: 'v_sales_invoices_full', columns: ['total_amount'] },
        { label: 'وهمي', view: 'v_nope_missing' },
      ],
    }, ctx)) as {
      error?: string;
      sections: Array<{ label: string; error?: string; rows: unknown[] }>;
    };
    expect(res.error).toBeUndefined();
    expect(res.sections).toHaveLength(2);
    expect(res.sections[0].label).toBe('المبيعات');
    expect(res.sections[0].error).toBeUndefined();
    expect(res.sections[1].label).toBe('وهمي');
    expect(res.sections[1].error).toContain('غير معروف');
    expect(res.sections[1].rows).toEqual([]);
  });

  it('requires at least one query spec', async () => {
    const tool = findTool('analytics.multi_query')!;
    const res = (await tool.execute({ queries: [] }, ctx)) as { error?: string };
    expect(res.error).toBeTruthy();
  });
});
