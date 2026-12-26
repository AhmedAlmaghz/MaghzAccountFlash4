import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, waitFor } from '@testing-library/react';

vi.mock('@/core/database/adapters', () => ({
  getDbAdapter: vi.fn(),
  isElectronPg: vi.fn(() => false),
}));

import { CashBoxDetailedReport } from './CashBoxDetailedReport';
import { getDbAdapter } from '@/core/database/adapters';
import { useAppStore } from '@/core/store';
import { useAuthStore } from '@/modules/auth/store';

const COMPANY_ID = '00000000-0000-0000-0000-000000000001';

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

describe('CashBoxDetailedReport tenant scoping (regression: empty on desktop)', () => {
  it('scopes cash_boxes/accounts/branches/users/journal_entries/transactions by company', async () => {
    const queries: string[] = [];
    vi.mocked(getDbAdapter).mockResolvedValue({
      query: vi.fn(async (sql: string) => {
        queries.push(sql);
        return { success: true, rows: [] };
      }),
    } as never);
    render(<CashBoxDetailedReport />);
    await waitFor(() => expect(queries.length).toBeGreaterThan(0));
    const sql = queries.join('\n');
    for (const alias of ['cb', 'a', 'b', 'u', 'je', 'tr']) {
      expect(sql, `alias ${alias} scoped`).toMatch(new RegExp(`${alias}\\.company_id\\s*=\\s*\\$1`));
    }
  });
});
