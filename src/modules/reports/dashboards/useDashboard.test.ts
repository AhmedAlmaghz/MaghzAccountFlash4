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
});
