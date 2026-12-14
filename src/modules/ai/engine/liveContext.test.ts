import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  getInvoiceTaxConfig: vi.fn(),
  adapterQuery: vi.fn(),
}));

vi.mock('../tools/writeTools/shared', () => ({
  getInvoiceTaxConfig: mocks.getInvoiceTaxConfig,
}));

vi.mock('@/core/database/adapters', () => ({
  getDbAdapter: vi.fn(async () => ({ query: mocks.adapterQuery })),
  isElectronPg: vi.fn(() => false),
}));

import { fetchLiveContext, peekLiveContext, clearLiveContextCache } from './liveContext';

describe('liveContext (Phase-5 extraction)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearLiveContextCache();
    mocks.getInvoiceTaxConfig.mockResolvedValue({ vatRate: 15, vatUnset: false, showVat: true });
    mocks.adapterQuery.mockResolvedValue({
      success: true,
      rows: [
        { key: 'tax.country_code', value: 'sa' },
        { key: 'ai.token_budget_per_session', value: '5000' },
      ],
    });
  });

  it('fetches VAT + country + budget, then serves cache without re-querying', async () => {
    const first = await fetchLiveContext('co-1');
    expect(first).toMatchObject({ vatRate: 15, vatOnInvoices: true, countryCode: 'SA', tokenBudget: 5000 });
    const second = await fetchLiveContext('co-1');
    expect(second).toEqual(first);
    expect(mocks.getInvoiceTaxConfig).toHaveBeenCalledTimes(1);
    expect(mocks.adapterQuery).toHaveBeenCalledTimes(1);
  });

  it('caches per company (no cross-tenant bleed)', async () => {
    await fetchLiveContext('co-1');
    mocks.adapterQuery.mockResolvedValueOnce({ success: true, rows: [{ key: 'tax.country_code', value: 'ae' }] });
    const other = await fetchLiveContext('co-2');
    expect(other.countryCode).toBe('AE');
    expect(peekLiveContext('co-1')?.countryCode).toBe('SA');
    expect(peekLiveContext('co-2')?.countryCode).toBe('AE');
  });

  it('omits vatRate when unset (unknown ≠ 0)', async () => {
    mocks.getInvoiceTaxConfig.mockResolvedValue({ vatRate: 0, vatUnset: true, showVat: true });
    const ctx = await fetchLiveContext('co-9');
    expect(ctx.vatRate).toBeUndefined();
    expect(ctx.vatOnInvoices).toBe(true);
  });

  it('clear forces a refetch; empty company short-circuits', async () => {
    await fetchLiveContext('co-1');
    clearLiveContextCache('co-1');
    expect(peekLiveContext('co-1')).toBeUndefined();
    await fetchLiveContext('co-1');
    expect(mocks.getInvoiceTaxConfig).toHaveBeenCalledTimes(2);
    await expect(fetchLiveContext('')).resolves.toEqual({});
  });

  it('degrades to {} when the tax config read fails', async () => {
    mocks.getInvoiceTaxConfig.mockRejectedValue(new Error('db down'));
    await expect(fetchLiveContext('co-x')).resolves.toEqual({});
  });
});
