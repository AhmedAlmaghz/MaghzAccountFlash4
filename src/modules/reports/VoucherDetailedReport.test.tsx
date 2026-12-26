import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, waitFor } from '@testing-library/react';

vi.mock('@/core/database/adapters', () => ({
  getDbAdapter: vi.fn(),
  isElectronPg: vi.fn(() => false),
}));

import { VoucherDetailedReport } from './VoucherDetailedReport';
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

describe('VoucherDetailedReport tenant scoping (regression: empty on desktop)', () => {
  it('scopes EVERY joined tenant table by company_id in both UNION branches', async () => {
    const queries: string[] = [];
    vi.mocked(getDbAdapter).mockResolvedValue({
      query: vi.fn(async (sql: string) => {
        queries.push(sql);
        return { success: true, rows: [] };
      }),
    } as never);
    render(<VoucherDetailedReport />);
    await waitFor(() => expect(queries.length).toBeGreaterThan(0));
    const sql = queries.join('\n');
    // Electron raw-SQL tenant gate: per-alias company_id=$company required
    // for receipt_vouchers, payment_vouchers, customers, sales_invoices,
    // cash_boxes, suppliers, accounts, purchase_invoices.
    for (const alias of ['v', 'c', 'si', 'cb', 's', 'ea', 'pi']) {
      expect(sql, `alias ${alias} scoped`).toMatch(new RegExp(`${alias}\\.company_id\\s*=\\s*\\$1`));
    }
  });
});
