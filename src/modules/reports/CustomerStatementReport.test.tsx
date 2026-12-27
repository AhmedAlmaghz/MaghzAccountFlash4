import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

vi.mock('@/core/database/adapters', () => ({
  getDbAdapter: vi.fn(),
  isElectronPg: vi.fn(() => false),
}));

import { CustomerStatementReport } from './CustomerStatementReport';
import { getDbAdapter } from '@/core/database/adapters';
import { useAppStore } from '@/core/store';
import { useAuthStore } from '@/modules/auth/store';

const COMPANY_ID = '00000000-0000-0000-0000-000000000001';

function mockAdapter(queryImpl: (sql: string, params?: unknown[]) => Promise<unknown>) {
  vi.mocked(getDbAdapter).mockResolvedValue({
    getContacts: vi.fn(async () => ({ success: true, data: [] })),
    query: vi.fn(queryImpl),
  } as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  useAppStore.setState({
    language: 'ar',
    activeCompany: { id: COMPANY_ID, name: 'شركتي', currency: 'YER' } as never,
  });
  useAuthStore.setState({
    user: { id: 'u1', role: 'super_admin' } as never,
    permissions: [] as never,
  });
});

describe('CustomerStatementReport tenant scoping (regression: all-zero aging on desktop)', () => {
  it('aliases and company-scopes all four aging legs', async () => {
    const queries: string[] = [];
    mockAdapter(async (sql) => {
      queries.push(sql);
      return { success: true, rows: [] };
    });
    render(<CustomerStatementReport />);
    await waitFor(() => expect(queries.length).toBeGreaterThan(0));
    const sql = queries.join('\n');
    // Electron tenant gate scopes per alias in multi-table statements;
    // unaliased company_id across 4 UNION legs was rejected wholesale and
    // the page rendered every bucket as zero.
    for (const alias of ['si', 'c', 'rv', 'sr']) {
      expect(sql, `alias ${alias} scoped`).toMatch(new RegExp(`${alias}\\.company_id\\s*=\\s*\\$1`));
    }
  });

  it('surfaces query failures instead of rendering all-zero buckets', async () => {
    mockAdapter(async () => ({ success: false, error: 'Cross-company access denied' }));
    render(<CustomerStatementReport />);
    expect(await screen.findByText(/Cross-company access denied/)).toBeInTheDocument();
  });
});
