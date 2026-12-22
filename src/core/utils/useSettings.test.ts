import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

vi.mock('@/core/database/adapters', () => ({
  getDbAdapter: vi.fn(),
  isElectronPg: vi.fn(() => true),
}));

import { useSettings, invalidateSettingsCache } from './useSettings';

describe('useSettings desktop RPC branch (Phase-94)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateSettingsCache();
  });

  it('resolves settings from core.getAppSettings row groups', async () => {
    const getAppSettings = vi.fn(async () => ({
      success: true,
      data: {
        taxCountryRows: [{ key: 'tax.country_code', value: 'SA' }],
        vatRows: [],
        currencyRows: [
          { is_default: false, code: 'USD' },
          { is_default: true, code: 'SAR' },
        ],
        defaultAccountRows: [{ function_key: 'default_cash', account_id: 'acc-1' }],
        branchRows: [{ id: 'branch-1' }],
        companyRows: [{ date_format: 'dd/MM/yyyy', decimal_places: 2, calendar: 'gregorian', fiscal_year_start: '2026-01-01T00:00:00.000Z' }],
        invoiceSettingRows: [{ key: 'invoice.showVat', value: 'false' }],
      },
    }));
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { core: { getAppSettings } },
    });
    try {
      const { result } = renderHook(() => useSettings('c1'));
      await waitFor(() => expect(result.current.settings).not.toBeNull());
      const s = result.current.settings!;
      expect(s.vatRate).toBe(15); // SA standard 0.15 -> percent
      expect(s.baseCurrency).toBe('SAR');
      expect(s.defaultCurrency).toBe('SAR');
      expect(s.defaultAccounts).toEqual({ default_cash: 'acc-1' });
      expect(s.defaultBranchId).toBe('branch-1');
      expect(s.dateFormat).toBe('dd/MM/yyyy');
      expect(s.fiscalYearStart).toBe('2026-01-01');
      expect(s.invoiceShowVat).toBe(false);
      expect(s.invoiceShowDiscount).toBe(true);
      expect(getAppSettings).toHaveBeenCalledWith({});
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
    }
  });
});
