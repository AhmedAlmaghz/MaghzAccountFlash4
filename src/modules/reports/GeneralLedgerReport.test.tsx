import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

vi.mock('@/core/database/adapters', () => ({
  getDbAdapter: vi.fn(),
  isElectronPg: vi.fn(() => false),
}));

import { GeneralLedgerReport } from './GeneralLedgerReport';
import { getDbAdapter } from '@/core/database/adapters';
import { useAppStore } from '@/core/store';
import { useAuthStore } from '@/modules/auth/store';

const COMPANY_ID = '00000000-0000-0000-0000-000000000001';

function mockAdapter(impl: (sql: string, params?: unknown[]) => Promise<unknown>) {
  vi.mocked(getDbAdapter).mockResolvedValue({ query: vi.fn(impl) } as never);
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

describe('GeneralLedgerReport tenant scoping (regression: empty on desktop)', () => {
  it('scopes EVERY joined tenant table by company_id (Electron raw-SQL gate)', async () => {
    const queries: string[] = [];
    mockAdapter(async (sql) => {
      queries.push(sql);
      return { success: true, rows: [] };
    });
    render(<GeneralLedgerReport />);
    await waitFor(() => expect(queries.length).toBeGreaterThan(0));
    const sql = queries.join('\n');
    // The gate (electron/dbHandler.js rawTenantScopeIsValid) rejects the
    // whole query unless each tenant table has alias.company_id = $company.
    // accounts was unscoped → rejection → silent empty report.
    expect(sql).toMatch(/je\.company_id\s*=\s*\$1/);
    expect(sql).toMatch(/t\.company_id\s*=\s*\$1/);
    expect(sql).toMatch(/a\.company_id\s*=\s*\$1/);
  });

  it('surfaces load failures instead of masquerading as "no data"', async () => {
    mockAdapter(async () => ({ success: false, error: 'Cross-company access denied' }));
    render(<GeneralLedgerReport />);
    expect(await screen.findByText(/Cross-company access denied/)).toBeInTheDocument();
  });
});
