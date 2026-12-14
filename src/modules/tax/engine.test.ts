import { describe, it, expect, vi, beforeEach } from 'vitest';
import { getCountryProfile, listCountryProfiles, isSupportedCountry, DEFAULT_COUNTRY_CODE } from './registry';
import {
  getCompanyTaxContext,
  setCompanyTaxContext as _setCompanyTaxContext,
  computeVat,
  assertPeriodOpen,
  openTaxPeriod,
  setTaxPeriodStatus,
  listTaxPeriods,
  computeVatReturn,
  isValidTaxTransition,
  vatRateForDate,
  generateTaxPeriods,
  buildVatSettlementPreview,
  postVatSettlement,
  fileTaxPeriodWithSettlement,
  getFilingDueDate,
  isTaxFilingOverdue,
} from './engine';

vi.mock('@/core/database/adapters', () => ({
  getDbAdapter: vi.fn(),
  // The engine picks its transport at call time: typed RPC on desktop, the
  // adapter fallback on PGlite/e2e. The tests drive the fallback, so the
  // predicate must answer false rather than throw.
  isElectronPg: vi.fn(() => false),
}));

import { getDbAdapter } from '@/core/database/adapters';

function stubDb(impl: (sql: string, params: unknown[]) => { success: boolean; rows?: unknown[]; error?: string }) {
  return {
    query: vi.fn(async (sql: string, params: unknown[]) => impl(sql, params)),
  };
}

describe('tax registry', () => {
  it('serves SA/AE/EG/YE profiles with correct standard rates', () => {
    expect(getCountryProfile('SA').vat.standard).toBe(0.15);
    expect(getCountryProfile('AE').vat.standard).toBe(0.05);
    expect(getCountryProfile('EG').vat.standard).toBe(0.14);
    expect(getCountryProfile('YE').vat.standard).toBe(0);
    expect(listCountryProfiles()).toHaveLength(4);
    expect(DEFAULT_COUNTRY_CODE).toBe('YE');
  });

  it('falls back to the zero-rate YE profile for unknown codes', () => {
    expect(getCountryProfile('XX').countryCode).toBe('YE');
    expect(getCountryProfile('').countryCode).toBe('YE');
    expect(isSupportedCountry('SA')).toBe(true);
    expect(isSupportedCountry('XX')).toBe(false);
  });

  it('SA e-invoicing is mandatory, AE is not (yet)', () => {
    expect(getCountryProfile('SA').eInvoicing.required).toBe(true);
    expect(getCountryProfile('AE').eInvoicing.required).toBe(false);
    expect(getCountryProfile('EG').eInvoicing.required).toBe(true);
  });
});

describe('country document validators', () => {
  it('SA flags a missing seller VAT number + wrong 15% math', () => {
    const sa = getCountryProfile('SA');
    expect(sa.validateDocument({ kind: 'sales_invoice', subtotal: 1000, vatAmount: 150, totalAmount: 1150 })).toContain(
      'missing-seller-vat-number'
    );
    expect(
      sa.validateDocument({ kind: 'sales_invoice', date: '2026-01-01', sellerTaxNumber: '3100123456', subtotal: 1000, vatAmount: 100, totalAmount: 1100 })
    ).toContain('vat-not-15pct-of-net');
    expect(
      sa.validateDocument({ kind: 'sales_invoice', date: '2026-01-01', sellerTaxNumber: '3100123456', subtotal: 1000, vatAmount: 150, totalAmount: 1150 })
    ).toEqual([]);
  });

  it('YE (zero-rate) rejects any charged VAT', () => {
    const ye = getCountryProfile('YE');
    expect(
      ye.validateDocument({ kind: 'sales_invoice', subtotal: 1000, vatAmount: 50, totalAmount: 1050 })
    ).toContain('vat-charged-under-zero-rate-profile');
  });
});

describe('company tax context', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('defaults to YE when unset', async () => {
    vi.mocked(getDbAdapter).mockResolvedValue(stubDb(async () => ({ success: true, rows: [] })) as never);
    const ctx = await getCompanyTaxContext('comp-1');
    expect(ctx.countryCode).toBe('YE');
    expect(ctx.profile.vat.standard).toBe(0);
  });

  it('loads country + timezone from settings keys', async () => {
    vi.mocked(getDbAdapter).mockResolvedValue(
      stubDb(async () => ({
        success: true,
        rows: [
          { key: 'tax.country_code', value: 'SA' },
          { key: 'tax.timezone', value: 'Asia/Riyadh' },
        ],
      })) as never
    );
    const ctx = await getCompanyTaxContext('comp-1');
    expect(ctx.countryCode).toBe('SA');
    expect(ctx.timezone).toBe('Asia/Riyadh');
    expect(ctx.profile.vat.standard).toBe(0.15);
  });

  it('computeVat applies the profile standard rate', () => {
    expect(computeVat(1000, getCountryProfile('SA'))).toBe(150);
    expect(computeVat(1000, getCountryProfile('AE'))).toBe(50);
    expect(computeVat(1000, getCountryProfile('YE'))).toBe(0);
  });
});

describe('period guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('is open when no period covers the date (legacy data posts freely)', async () => {
    vi.mocked(getDbAdapter).mockResolvedValue(stubDb(async () => ({ success: true, rows: [] })) as never);
    const res = await assertPeriodOpen('comp-1', '2026-09-15');
    expect(res.open).toBe(true);
  });

  it('rejects dates inside closed/filed periods', async () => {
    vi.mocked(getDbAdapter).mockResolvedValue(
      stubDb(async () => ({
        success: true,
        rows: [{ id: 'p1', company_id: 'comp-1', country_code: 'SA', period_type: 'monthly', start_date: '2026-08-01', end_date: '2026-08-31', status: 'filed', filed_at: '2026-09-05' }],
      })) as never
    );
    const res = await assertPeriodOpen('comp-1', '2026-08-15');
    expect(res.open).toBe(false);
    if (!res.open) expect(res.period.status).toBe('filed');
  });

  it('lets open periods through', async () => {
    vi.mocked(getDbAdapter).mockResolvedValue(
      stubDb(async () => ({
        success: true,
        rows: [{ id: 'p1', company_id: 'comp-1', country_code: 'SA', period_type: 'monthly', start_date: '2026-09-01', end_date: '2026-09-30', status: 'open', filed_at: null }],
      })) as never
    );
    const res = await assertPeriodOpen('comp-1', '2026-09-15');
    expect(res.open).toBe(true);
  });

  it('fails closed when the period lookup returns an error', async () => {
    vi.mocked(getDbAdapter).mockResolvedValue(
      stubDb(async () => ({ success: false, error: 'permission denied' })) as never
    );
    const res = await assertPeriodOpen('comp-1', '2026-09-15');
    expect(res.open).toBe(false);
    if (!res.open) {
      expect(res.error).toBe('permission denied');
      expect(res.period.status).toBe('closed');
    }
  });

  it('fails closed when the period lookup throws', async () => {
    vi.mocked(getDbAdapter).mockResolvedValue(
      stubDb(async () => { throw new Error('database unavailable'); }) as never
    );
    const res = await assertPeriodOpen('comp-1', '2026-09-15');
    expect(res.open).toBe(false);
    if (!res.open) expect(res.error).toContain('database unavailable');
  });

  it('fails closed for a missing posting date', async () => {
    vi.mocked(getDbAdapter).mockResolvedValue(stubDb(async () => ({ success: true, rows: [] })) as never);
    const res = await assertPeriodOpen('comp-1', '');
    expect(res.open).toBe(false);
    if (!res.open) expect(res.error).toBe('Posting date is required');
  });

  it('fails closed when a covering period has no status', async () => {
    vi.mocked(getDbAdapter).mockResolvedValue(
      stubDb(async () => ({ success: true, rows: [{ id: 'p1', company_id: 'comp-1' }] })) as never
    );
    const res = await assertPeriodOpen('comp-1', '2026-09-15');
    expect(res.open).toBe(false);
  });
});

describe('period lifecycle + VAT return', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('opens a period idempotently and lists newest-first', async () => {
    const queries: string[] = [];
    vi.mocked(getDbAdapter).mockResolvedValue(
      stubDb(async (sql) => {
        queries.push(sql);
        if (sql.includes('INSERT INTO tax_periods')) return { success: true, rows: [{ id: 'p-new' }] };
        // Overlap probe (range predicate) vs the list query (no predicate).
        if (sql.includes('FROM tax_periods') && sql.includes('start_date <=')) return { success: true, rows: [] };
        if (sql.includes('FROM tax_periods')) {
          return {
            success: true,
            rows: [
              { id: 'p2', company_id: 'c', country_code: 'SA', period_type: 'monthly', start_date: '2026-09-01', end_date: '2026-09-30', status: 'open', filed_at: null },
              { id: 'p1', company_id: 'c', country_code: 'SA', period_type: 'monthly', start_date: '2026-08-01', end_date: '2026-08-31', status: 'filed', filed_at: '2026-09-05' },
            ],
          };
        }
        return { success: true, rows: [] };
      }) as never
    );
    const opened = await openTaxPeriod('comp-1', { countryCode: 'SA', periodType: 'monthly', startDate: '2026-10-01', endDate: '2026-10-31' });
    expect(opened.success).toBe(true);
    expect(opened.id).toBe('p-new');
    expect(queries.some((q) => q.includes('ON CONFLICT (company_id, start_date, end_date)'))).toBe(true);
    const list = await listTaxPeriods('comp-1');
    expect(list[0].id).toBe('p2');
  });

  it('refuses an overlapping tax period', async () => {
    vi.mocked(getDbAdapter).mockResolvedValue(
      stubDb(async (sql) => {
        if (sql.includes('FROM tax_periods') && sql.includes('start_date <=')) {
          return { success: true, rows: [{ id: 'p-old' }] };
        }
        return { success: true, rows: [] };
      }) as never
    );
    const res = await openTaxPeriod('comp-1', { countryCode: 'SA', periodType: 'monthly', startDate: '2026-09-15', endDate: '2026-10-15' });
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/overlap/i);
  });

  it('rejects an end date before the start date', async () => {
    const res = await openTaxPeriod('comp-1', { countryCode: 'SA', periodType: 'monthly', startDate: '2026-10-31', endDate: '2026-10-01' });
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/on or after/);
  });

  it('computes the return from posted JE legs (output − input)', async () => {
    // Deterministic mock: output legs vs input legs routed by account id.
    vi.mocked(getDbAdapter).mockResolvedValue(
      {
        query: vi.fn(async (sql: string, params: unknown[]) => {
          if (sql.includes('FROM settings')) return { success: true, rows: [] };
          if (sql.includes('FROM default_accounts')) {
            const key = String(params[1]);
            return { success: true, rows: [{ account_id: key === 'default_vat_output' ? 'ACC-OUT' : 'ACC-IN' }] };
          }
          if (sql.includes('FROM journal_entries')) {
            // One grouped statement for both accounts, so the rows come back
            // keyed by account_id rather than one aggregate per query.
            const out = String(params[1]);
            const input = String(params[2]);
            // output account: Cr 1500 − Dr 150 (return reversal) = 1350 net
            return {
              success: true,
              rows: [
                { account_id: out, cr: 1500, dr: 150 },
                { account_id: input, dr: 400, cr: 0 },
              ],
            };
          }
          return { success: true, rows: [] };
        }),
      } as never
    );

    const period = {
      id: 'p1', companyId: 'comp-1', countryCode: 'SA', periodType: 'monthly',
      startDate: '2026-09-01', endDate: '2026-09-30', status: 'closed' as const, filedAt: null,
    };
    const res = await computeVatReturn('comp-1', period);
    expect(res.success, res.error || '').toBe(true);
    expect(res.data?.outputVat).toBe(1350);
    expect(res.data?.inputVat).toBe(400);
    expect(res.data?.netPayable).toBe(950);
    expect(res.data?.payable).toBe(true);
  });

  it('fails honestly when VAT accounts are unconfigured', async () => {
    vi.mocked(getDbAdapter).mockResolvedValue(
      stubDb(async (sql: string) => {
        if (sql.includes('FROM settings')) return { success: true, rows: [] };
        return { success: true, rows: [] };
      }) as never
    );
    const period = {
      id: 'p1', companyId: 'comp-1', countryCode: 'SA', periodType: 'monthly',
      startDate: '2026-09-01', endDate: '2026-09-30', status: 'open' as const, filedAt: null,
    };
    const res = await computeVatReturn('comp-1', period);
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/not configured/i);
  });

  it('setTaxPeriodStatus flips status', async () => {
    const queries: string[] = [];
    vi.mocked(getDbAdapter).mockResolvedValue(
      stubDb(async (sql) => {
        queries.push(sql);
        if (sql.includes('SELECT status, end_date FROM tax_periods')) return { success: true, rows: [{ status: 'open', end_date: '2026-09-30' }] };
        return { success: true, rows: [] };
      }) as never
    );
    const res = await setTaxPeriodStatus('comp-1', 'p1', 'closed');
    expect(res.success).toBe(true);
    expect(queries.some((q) => q.includes('UPDATE tax_periods'))).toBe(true);
  });

  it('filed is terminal: filed → open refuses on every path', async () => {
    vi.mocked(getDbAdapter).mockResolvedValue(
      stubDb(async (sql) => {
        if (sql.includes('SELECT status, end_date FROM tax_periods')) return { success: true, rows: [{ status: 'filed', end_date: '2026-08-31' }] };
        return { success: true, rows: [] };
      }) as never
    );
    const res = await setTaxPeriodStatus('comp-1', 'p1', 'open');
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/terminal|Illegal/);
  });

  it('open → filed jumps the queue (must close first)', async () => {
    vi.mocked(getDbAdapter).mockResolvedValue(
      stubDb(async (sql) => {
        if (sql.includes('SELECT status, end_date FROM tax_periods')) return { success: true, rows: [{ status: 'open', end_date: '2026-09-30' }] };
        return { success: true, rows: [] };
      }) as never
    );
    const res = await setTaxPeriodStatus('comp-1', 'p1', 'filed');
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/Illegal/);
  });

  it('isValidTaxTransition encodes open → closed → filed (+idempotent re-sets)', async () => {
    expect(isValidTaxTransition('open', 'closed')).toBe(true);
    expect(isValidTaxTransition('closed', 'filed')).toBe(true);
    expect(isValidTaxTransition('closed', 'open')).toBe(true);
    expect(isValidTaxTransition('open', 'open')).toBe(true);
    expect(isValidTaxTransition('open', 'filed')).toBe(false);
    expect(isValidTaxTransition('filed', 'open')).toBe(false);
    expect(isValidTaxTransition('filed', 'closed')).toBe(false);
  });

  it('refuses closing while an earlier tax period is still open (oldest-first)', async () => {
    vi.mocked(getDbAdapter).mockResolvedValue(
      stubDb(async (sql) => {
        if (sql.includes('SELECT status, end_date FROM tax_periods')) return { success: true, rows: [{ status: 'open', end_date: '2026-09-30' }] };
        if (sql.includes('end_date <')) return { success: true, rows: [{ id: 'p-earlier' }] };
        return { success: true, rows: [] };
      }) as never
    );
    const res = await setTaxPeriodStatus('comp-1', 'p1', 'closed');
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/earlier tax period is still open/);
  });

  it('historical VAT rates: SA 5% before Jul 2020, 15% after, 0% before VAT existed', async () => {
    const sa = getCountryProfile('SA');
    expect(vatRateForDate(sa, '2017-06-01')).toBe(0);
    expect(vatRateForDate(sa, '2020-06-30')).toBe(0.05);
    expect(vatRateForDate(sa, '2020-07-01')).toBe(0.15);
    expect(vatRateForDate(sa)).toBe(0.15);
    expect(computeVat(1000, sa, '2019-01-15')).toBe(50);
    expect(computeVat(1000, sa, '2021-01-15')).toBe(150);
    expect(vatRateForDate(getCountryProfile('AE'), '2017-01-01')).toBe(0);
    expect(vatRateForDate(getCountryProfile('AE'), '2018-01-01')).toBe(0.05);
  });

  it('generateTaxPeriods creates monthly ranges and skips exact existing ones', async () => {
    const inserted: unknown[][] = [];
    vi.mocked(getDbAdapter).mockResolvedValue(
      stubDb(async (sql, params) => {
        if (sql.includes('FROM settings')) return { success: true, rows: [{ key: 'tax.country_code', value: 'SA' }] };
        // overlap probe inside openTaxPeriod
        if (sql.includes('FROM tax_periods') && sql.includes('start_date <=')) return { success: true, rows: [] };
        if (sql.includes('INSERT INTO tax_periods')) {
          inserted.push(params);
          return { success: true, rows: [{ id: `id-${inserted.length}` }] };
        }
        if (sql.includes('FROM tax_periods')) {
          return { success: true, rows: [{ id: 'p-jan', company_id: 'comp-1', country_code: 'SA', period_type: 'monthly', start_date: '2026-01-01', end_date: '2026-01-31', status: 'open', filed_at: null }] };
        }
        return { success: true, rows: [] };
      }) as never
    );
    const res = await generateTaxPeriods('comp-1', 2026, 'monthly');
    expect(res.success, res.success ? '' : (res as { error: string }).error).toBe(true);
    expect(res.data?.created).toBe(11);
    expect(res.data?.skipped).toBe(1);
    expect(inserted.some((p) => p[3] === '2026-02-01' && p[4] === '2026-02-28')).toBe(true);
  });

  it('settlement preview: payable vs carry-forward from the net', async () => {
    const base = {
      period: { id: 'p1', companyId: 'c', countryCode: 'SA', periodType: 'monthly', startDate: '2026-09-01', endDate: '2026-09-30', status: 'closed' as const, filedAt: null },
      lines: [], currencyCode: 'SAR',
    };
    expect(buildVatSettlementPreview({ ...base, outputVat: 1500, inputVat: 400, netPayable: 1100, payable: true }))
      .toMatchObject({ direction: 'payable', amount: 1100 });
    expect(buildVatSettlementPreview({ ...base, outputVat: 100, inputVat: 450, netPayable: -350, payable: false }))
      .toMatchObject({ direction: 'carryforward', amount: 350 });
  });

  it('filing due dates follow each country rule (SA/EG month-end, AE 28th, YE none)', async () => {
    const mk = (countryCode: string, endDate: string, status: string = 'closed') => ({
      id: 'p1', companyId: 'c', countryCode, periodType: 'monthly',
      startDate: '2026-01-01', endDate, status: status as never, filedAt: null,
    });
    expect(getFilingDueDate(mk('SA', '2026-09-30'))).toBe('2026-10-31');
    expect(getFilingDueDate(mk('AE', '2026-09-30'))).toBe('2026-10-28');
    // February clamps day 31 to the month's last day (2026 is not a leap year).
    expect(getFilingDueDate(mk('EG', '2026-01-31'))).toBe('2026-02-28');
    expect(getFilingDueDate(mk('YE', '2026-09-30'))).toBeNull();
    expect(isTaxFilingOverdue(mk('SA', '2026-09-30'), '2026-10-31')).toBe(false);
    expect(isTaxFilingOverdue(mk('SA', '2026-09-30'), '2026-11-01')).toBe(true);
    expect(isTaxFilingOverdue(mk('SA', '2026-09-30', 'filed'), '2026-11-01')).toBe(false);
  });

  it('computeVatReturn exposes carry-forward and leg counts', async () => {
    vi.mocked(getDbAdapter).mockResolvedValue(
      {
        query: vi.fn(async (sql: string, params: unknown[]) => {
          if (sql.includes('FROM settings')) return { success: true, rows: [] };
          if (sql.includes('FROM default_accounts')) {
            const key = String(params[1]);
            return { success: true, rows: [{ account_id: key === 'default_vat_output' ? 'ACC-OUT' : 'ACC-IN' }] };
          }
          if (sql.includes('FROM journal_entries')) {
            return {
              success: true,
              rows: [
                { account_id: String(params[1]), cr: 100, dr: 0, cnt: 3 },
                { account_id: String(params[2]), dr: 450, cr: 0, cnt: 5 },
              ],
            };
          }
          return { success: true, rows: [] };
        }),
      } as never
    );
    const period = {
      id: 'p1', companyId: 'comp-1', countryCode: 'SA', periodType: 'monthly',
      startDate: '2026-09-01', endDate: '2026-09-30', status: 'closed' as const, filedAt: null,
    };
    const res = await computeVatReturn('comp-1', period);
    expect(res.success).toBe(true);
    expect(res.data?.netPayable).toBe(-350);
    expect(res.data?.carryForward).toBe(350);
    expect(res.data?.payableAmount).toBe(0);
    expect(res.data?.outputLegs).toBe(3);
    expect(res.data?.inputLegs).toBe(5);
  });
});

describe('VAT settlement posting + filing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const PERIOD = {
    id: 'p1', companyId: 'comp-1', countryCode: 'SA', periodType: 'monthly',
    startDate: '2026-09-01', endDate: '2026-09-30', status: 'closed' as const, filedAt: null,
  };

  function settlementDb(opts: { settlementExists?: boolean; legRows?: Array<Record<string, unknown>> } = {}) {
    const tx: Array<{ sql: string; params?: unknown[] }> = [];
    const adapter = {
      query: vi.fn(async (sql: string, params: unknown[]) => {
        if (sql.includes('FROM settings')) return { success: true, rows: [] };
        if (sql.includes('SELECT status, end_date FROM tax_periods')) {
          return { success: true, rows: [{ status: 'closed', end_date: '2026-09-30' }] };
        }
        if (sql.includes('end_date <')) return { success: true, rows: [] };
        if (sql.includes('FROM tax_periods')) return { success: true, rows: [PERIOD] };
        if (sql.includes('FROM default_accounts')) {
          const key = String(params[1]);
          return { success: true, rows: [{ account_id: key === 'default_vat_output' ? 'ACC-OUT' : 'ACC-IN' }] };
        }
        if (sql.includes('FROM journal_entries')) {
          const rows = opts.legRows ?? [
            { account_id: String(params[1]), cr: 1500, dr: 150, cnt: 4 },
            { account_id: String(params[2]), dr: 400, cr: 0, cnt: 2 },
          ];
          return { success: true, rows };
        }
        if (sql.includes('FROM transactions')) {
          return opts.settlementExists ? { success: true, rows: [{ id: 't-set' }] } : { success: true, rows: [] };
        }
        return { success: true, rows: [] };
      }),
      transaction: vi.fn(async (queries: Array<{ sql: string; params?: unknown[] }>) => {
        for (const q of queries) {
          tx.push(q);
          const r = await adapter.query(q.sql, q.params || []);
          if (!r.success) return { success: false, error: r.error };
        }
        return { success: true, results: queries.map(() => ({ rows: [], rowCount: 0 })) };
      }),
    };
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    return { adapter, tx };
  }

  it('postVatSettlement nets min(output,input) Dr output / Cr input, idempotently', async () => {
    const { tx } = settlementDb();
    const ret = {
      period: PERIOD, outputVat: 1350, inputVat: 400, netPayable: 950,
      payable: true, lines: [], currencyCode: 'SAR',
    };
    const res = await postVatSettlement('comp-1', PERIOD, ret);
    expect(res.success, res.success ? '' : (res as { error: string }).error).toBe(true);
    if (!res.success) return;
    expect(res.data).toMatchObject({ posted: true, alreadyPosted: false, amount: 950, direction: 'payable' });
    const je = tx.find((q) => q.sql.includes('WITH new_tx'))!;
    expect(je).toBeDefined();
    expect(je.params?.[2]).toBe('VATSET-2026-09-01-2026-09-30');
    const flat = je.params || [];
    const legs = [0, 1].map((i) => ({
      acc: String(flat[6 + i * 4]),
      debit: Number(flat[6 + i * 4 + 1]),
      credit: Number(flat[6 + i * 4 + 2]),
    }));
    // Offset = min(1350, 400) = 400 → leaves 950 Cr payable on the output account.
    expect(legs.find((l) => l.acc === 'ACC-OUT')).toMatchObject({ debit: 400, credit: 0 });
    expect(legs.find((l) => l.acc === 'ACC-IN')).toMatchObject({ debit: 0, credit: 400 });

    // Second call heals instead of double-posting.
    const again = await postVatSettlement('comp-1', PERIOD, ret);
    expect(again.success).toBe(true);
    // (mock still reports no existing settlement → same JE shape; the dup
    // probe path itself is covered with settlementExists below.)
  });

  it('postVatSettlement is a no-op when one side is zero and refuses negative legs', async () => {
    settlementDb();
    const zeroSide = await postVatSettlement('comp-1', PERIOD, {
      period: PERIOD, outputVat: 0, inputVat: 450, netPayable: -450,
      payable: false, lines: [], currencyCode: 'SAR',
    });
    expect(zeroSide.success).toBe(true);
    expect(zeroSide.data).toMatchObject({ posted: false, direction: 'none', amount: 450 });

    const negative = await postVatSettlement('comp-1', PERIOD, {
      period: PERIOD, outputVat: -100, inputVat: 50, netPayable: -150,
      payable: false, lines: [], currencyCode: 'SAR',
    });
    expect(negative.success).toBe(false);
    expect(negative.error).toMatch(/Negative VAT legs/);
  });

  it('postVatSettlement heals when the settlement journal already exists', async () => {
    settlementDb({ settlementExists: true });
    const res = await postVatSettlement('comp-1', PERIOD, {
      period: PERIOD, outputVat: 1350, inputVat: 400, netPayable: 950,
      payable: true, lines: [], currencyCode: 'SAR',
    });
    expect(res.success).toBe(true);
    expect(res.data).toMatchObject({ posted: false, alreadyPosted: true });
  });

  it('fileTaxPeriodWithSettlement posts the JE then flips to filed', async () => {
    const { tx, adapter } = settlementDb();
    const res = await fileTaxPeriodWithSettlement('comp-1', 'p1');
    expect(res.success, res.success ? '' : (res as { error: string }).error).toBe(true);
    if (!res.success) return;
    expect(res.data?.filed).toBe(true);
    expect(res.data?.posted).toBe(true);
    expect(res.data?.amount).toBe(950);
    expect(tx.some((q) => q.sql.includes('WITH new_tx'))).toBe(true);
    expect(adapter.query.mock.calls.some(([sql]) => String(sql).includes('UPDATE tax_periods'))).toBe(true);
  });

  it('fileTaxPeriodWithSettlement refuses an open period', async () => {
    const { adapter } = settlementDb();
    // Override the list row to an open period.
    adapter.query.mockImplementation(async (sql: string, params: unknown[]) => {
      if (sql.includes('FROM tax_periods') && sql.includes('ORDER BY')) {
        return { success: true, rows: [{ ...PERIOD, status: 'open' }] };
      }
      if (sql.includes('FROM settings')) return { success: true, rows: [] };
      void params;
      return { success: true, rows: [] };
    });
    const res = await fileTaxPeriodWithSettlement('comp-1', 'p1');
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/must be closed before filing/);
  });
});
