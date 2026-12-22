import { useState, useEffect, useCallback } from 'react';
import { getDbAdapter, isElectronPg } from '@/core/database/adapters';
import { YER_CODE } from '@/core/utils/currencyConverter';
import { getCountryProfile } from '@/modules/tax/registry';
import { cachedPromise, invalidateQueryCache } from '@/core/utils/queryCache';

interface AppSettings {
  vatRate: number;
  vatAccountId?: string;
  defaultCurrency: string;
  baseCurrency: string;
  defaultBranchId?: string;
  defaultAccounts: Record<string, string>;
  dateFormat: string;
  decimalPlaces: number;
  calendar: 'gregorian' | 'hijri';
  fiscalYearStart?: string;
  invoiceShowDiscount: boolean;
  invoiceShowVat: boolean;
  /** Show the optional paper-document reference on invoices and vouchers. */
  showReference: boolean;
}

/**
 * The settings are read by EVERY component that needs a number format, a
 * VAT rate or a default account — the dashboard mounts a dozen of them, so
 * without a cache one screen issued ~100 identical queries.
 *
 * The cache itself lives in `core/utils/queryCache` (shared with the
 * dashboard reads): an in-flight promise per company, so N concurrent mounts
 * share ONE round trip, plus a short-lived result cache so a component
 * mounted later reuses the answer.
 *
 * The TTL keeps it honest: a settings write invalidates the cache through
 * invalidateSettingsCache(), and anything older than the TTL is refetched.
 */
const SETTINGS_TTL_MS = 30_000;

/** Drop the cached settings (all companies, or one). */
export function invalidateSettingsCache(companyId?: string): void {
  invalidateQueryCache(companyId ? `settings:${companyId}` : 'settings:');
}

/** VAT percent from the country-code setting row (null when unset/unknown). */
function vatRateFromCountryRows(rows: Array<Record<string, unknown>>): number | null {
  try {
    const rawCC = rows[0]?.value ? String(rows[0].value).trim().toUpperCase() : '';
    if (!rawCC) return null;
    const profile = getCountryProfile(rawCC);
    // profile.vat.standard is 0.15 for SA, 0 for YE etc. Convert to percent (15).
    return Math.round(profile.vat.standard * 100 * 100) / 100;
  } catch {
    return null;
  }
}

/** Read every setting the app needs in one pass. */
async function readSettings(companyId: string): Promise<AppSettings> {
  const finish = (f: {
    taxCountryRows: Record<string, unknown>[];
    vatRows: Record<string, unknown>[];
    currencyRows: Record<string, unknown>[];
    defaultAccountRows: Record<string, unknown>[];
    branchRows: Record<string, unknown>[];
    companyRows: Record<string, unknown>[];
    invoiceSettingRows: Record<string, unknown>[];
  }): AppSettings => {
    const vatRate = vatRateFromCountryRows(f.taxCountryRows) ?? (f.vatRows[0] ? Number(f.vatRows[0].vat_rate) : 15);
    const defaultCurrencyRow = f.currencyRows.find((c) => c.is_default);
    const baseCurrency = defaultCurrencyRow?.code ? String(defaultCurrencyRow.code) : YER_CODE;
    const defaultAccounts: Record<string, string> = {};
    for (const row of f.defaultAccountRows) {
      if (row.function_key && row.account_id) {
        defaultAccounts[String(row.function_key)] = String(row.account_id);
      }
    }
    const defaultBranchId = f.branchRows[0]?.id ? String(f.branchRows[0].id) : undefined;
    const companyRow = f.companyRows[0] as Record<string, unknown> | undefined;
    const dateFormat = companyRow?.date_format ? String(companyRow.date_format) : 'yyyy-MM-dd';
    // NULL (legacy rows) means "unset" — fall back to 2, not 0
    // (Number(null) === 0 would silently force whole-unit display).
    const decimalPlaces = companyRow?.decimal_places != null ? Number(companyRow.decimal_places) : 2;
    const calendar = companyRow?.calendar === 'hijri' ? 'hijri' : 'gregorian';
    const fiscalYearStart = companyRow?.fiscal_year_start ? String(companyRow.fiscal_year_start).split('T')[0] : undefined;
    // Invoice display settings (global for sales & purchases)
    let invoiceShowDiscount = true;
    let invoiceShowVat = true;
    let showReference = true;
    for (const row of f.invoiceSettingRows) {
      if (row.key === 'invoice.showDiscount') invoiceShowDiscount = row.value === 'true';
      if (row.key === 'invoice.showVat') invoiceShowVat = row.value === 'true';
      if (row.key === 'documents.showReference') showReference = row.value === 'true';
    }
    return {
      vatRate,
      baseCurrency,
      defaultCurrency: baseCurrency,
      defaultAccounts,
      defaultBranchId,
      dateFormat,
      decimalPlaces,
      calendar,
      fiscalYearStart,
      invoiceShowDiscount,
      invoiceShowVat,
      showReference,
    };
  };
  // Phase-94: typed settings bundle on desktop (one handler call).
  if (isElectronPg()) {
    const surface = typeof window !== 'undefined' ? window.electronDB?.core : undefined;
    if (!surface?.getAppSettings) throw new Error('RPC unavailable');
    const res = await surface.getAppSettings({});
    if (!res.success || !res.data) throw new Error(res.error || 'Failed to load settings');
    const d = res.data;
    return finish({
      taxCountryRows: (d.taxCountryRows || []) as Record<string, unknown>[],
      vatRows: (d.vatRows || []) as Record<string, unknown>[],
      currencyRows: (d.currencyRows || []) as Record<string, unknown>[],
      defaultAccountRows: (d.defaultAccountRows || []) as Record<string, unknown>[],
      branchRows: (d.branchRows || []) as Record<string, unknown>[],
      companyRows: (d.companyRows || []) as Record<string, unknown>[],
      invoiceSettingRows: (d.invoiceSettingRows || []) as Record<string, unknown>[],
    });
  } else {
    const adapter = await getDbAdapter();
    let taxCountryRows: Record<string, unknown>[] = [];
    try {
      const taxRes = await adapter.query<{ key: string; value: string }>(
        `SELECT key, value FROM settings WHERE company_id = $1 AND key = 'tax.country_code' LIMIT 1`,
        [companyId]
      );
      if (taxRes.success && taxRes.rows) taxCountryRows = taxRes.rows as unknown as Record<string, unknown>[];
    } catch {
      /* ignore, fallback below */
    }
    let vatRows: Record<string, unknown>[] = [];
    if (vatRateFromCountryRows(taxCountryRows) === null) {
      const vatResult = await adapter.query<{ vat_rate: number }>(
        `SELECT vat_rate FROM vat_settings WHERE company_id = $1 AND is_active = true LIMIT 1`,
        [companyId]
      );
      if (vatResult.success && vatResult.rows) vatRows = vatResult.rows as unknown as Record<string, unknown>[];
    }
    // Load currencies
    const currResult = await adapter.query<{ is_default: boolean; code: string }>(
      `SELECT is_default, code FROM currencies WHERE company_id = $1 AND is_active = true`,
      [companyId]
    );
    const currencyRows = currResult.success && currResult.rows ? (currResult.rows as unknown as Record<string, unknown>[]) : [];
    // Load default accounts
    const defaultAccountsResult = await adapter.query<{ function_key: string; account_id: string }>(
      `SELECT function_key, account_id FROM default_accounts WHERE company_id = $1`,
      [companyId]
    );
    const defaultAccountRows = defaultAccountsResult.success && defaultAccountsResult.rows ? (defaultAccountsResult.rows as unknown as Record<string, unknown>[]) : [];
    // Load default branch
    const branchResult = await adapter.query<{ id: string }>(
      `SELECT id FROM branches WHERE company_id = $1 AND is_active = true ORDER BY created_at ASC LIMIT 1`,
      [companyId]
    );
    const branchRows = branchResult.success && branchResult.rows ? (branchResult.rows as unknown as Record<string, unknown>[]) : [];
    // Load company format settings
    const companyResult = await adapter.query<{ date_format: string; decimal_places: number; calendar: string; fiscal_year_start: string }>(
      `SELECT date_format, decimal_places, calendar, fiscal_year_start FROM companies WHERE id = $1 LIMIT 1`,
      [companyId]
    );
    const companyRows = companyResult.success && companyResult.rows ? (companyResult.rows as unknown as Record<string, unknown>[]) : [];
    // Load invoice display settings (global for sales & purchases)
    let invoiceSettingRows: Record<string, unknown>[] = [];
    try {
      const invSettingsResult = await adapter.query<{ key: string; value: string }>(
        `SELECT key, value FROM settings WHERE company_id = $1 AND key IN ('invoice.showDiscount', 'invoice.showVat', 'documents.showReference')`,
        [companyId]
      );
      if (invSettingsResult.success && invSettingsResult.rows) {
        invoiceSettingRows = invSettingsResult.rows as unknown as Record<string, unknown>[];
      }
    } catch {
      // defaults remain true
    }
    return finish({ taxCountryRows, vatRows, currencyRows, defaultAccountRows, branchRows, companyRows, invoiceSettingRows });
  }
}

export function useSettings(companyId: string) {
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [isLoading, setIsLoading] = useState(false);

  const loadSettings = useCallback(async () => {
    if (!companyId) return;

    setIsLoading(true);
    try {
      const data = await cachedPromise(
        `settings:${companyId}`,
        SETTINGS_TTL_MS,
        () => readSettings(companyId),
      );
      setSettings(data);
    } catch (_error) {
      // Error handled via setError below
    } finally {
      setIsLoading(false);
    }
  }, [companyId]);

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  return { settings, isLoading, reload: loadSettings };
}