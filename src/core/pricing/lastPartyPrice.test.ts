import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/core/database/adapters', () => ({
  getDbAdapter: vi.fn(),
  isElectronPg: vi.fn(() => false),
}));

import { getDbAdapter } from '@/core/database/adapters';
import {
  convertLastPrice,
  getLastPartyPrice,
  pickLastPriceRow,
  type LastPriceRow,
} from './lastPartyPrice';

const row = (patch: Partial<LastPriceRow>): LastPriceRow => ({
  unitPrice: 1200,
  unitFactor: 12,
  unitId: 'carton',
  currencyCode: 'YER',
  exchangeRate: 1,
  date: '2026-11-01',
  docNumber: 'INV-1',
  ...patch,
});

describe('convertLastPrice (pure unit/currency conversion)', () => {
  it('same unit + same currency passes through', () => {
    expect(convertLastPrice(row({}), { unitFactor: 12, exchangeRate: 1 })).toBe(1200);
  });

  it('carton price converts down to piece price via factors', () => {
    // 1200 per carton of 12 → 100 per piece
    expect(convertLastPrice(row({}), { unitFactor: 1, exchangeRate: 1 })).toBe(100);
  });

  it('piece price converts up to carton price', () => {
    expect(convertLastPrice(row({ unitPrice: 100, unitFactor: 1, unitId: 'pc' }), { unitFactor: 12, exchangeRate: 1 })).toBe(1200);
  });

  it('cross-currency converts through base amounts (rate = base per unit)', () => {
    // Last: $10/piece at 1500 base-per-$ → base 15000/pc.
    // Current doc in base currency (rate 1) → 15000.
    expect(
      convertLastPrice(
        row({ unitPrice: 10, unitFactor: 1, unitId: 'pc', currencyCode: 'USD', exchangeRate: 1500 }),
        { unitFactor: 1, exchangeRate: 1 },
      ),
    ).toBe(15000);
    // Reverse: last in base (15000 @1) → current USD @1500 → $10.
    expect(
      convertLastPrice(
        row({ unitPrice: 15000, unitFactor: 1, unitId: 'pc', currencyCode: 'YER', exchangeRate: 1 }),
        { unitFactor: 1, exchangeRate: 1500 },
      ),
    ).toBe(10);
  });

  it('defaults missing factors/rates to 1 and rejects garbage', () => {
    expect(convertLastPrice(row({ unitPrice: 0 }), {})).toBeNull();
    expect(convertLastPrice(row({ unitPrice: -5 }), {})).toBeNull();
    expect(convertLastPrice(row({ unitFactor: 0, exchangeRate: 0 }), { unitFactor: 0, exchangeRate: 0 })).toBe(1200);
  });
});

describe('pickLastPriceRow', () => {
  it('prefers same-unit over newer different-unit', () => {
    const rows = [row({ unitId: 'pc', unitPrice: 100 }), row({ unitId: 'carton', unitPrice: 1200 })];
    expect(pickLastPriceRow(rows, 'carton')?.unitPrice).toBe(1200);
    expect(pickLastPriceRow(rows, null)?.unitPrice).toBe(100);
    expect(pickLastPriceRow([], 'pc')).toBeNull();
  });

  it('tier fallback: posted beats newer draft; draft-only history still resolves drafts', () => {
    const rows = [
      row({ unitPrice: 300, isDraft: true, date: '2026-12-10' }),
      row({ unitPrice: 250, isDraft: false, date: '2026-11-01' }),
    ];
    expect(pickLastPriceRow(rows, null)?.unitPrice).toBe(250);
    expect(pickLastPriceRow([rows[0]], null)?.unitPrice).toBe(300);
  });
});

function mockAdapter(rows: unknown[]) {
  const query = vi.fn(async () => ({ success: true, rows }));
  vi.mocked(getDbAdapter).mockResolvedValue({ query } as unknown as Awaited<ReturnType<typeof getDbAdapter>>);
  return query;
}

beforeEach(() => {
  vi.mocked(getDbAdapter).mockReset();
});

describe('getLastPartyPrice (posted documents only)', () => {
  it('sales: queries posted sales lines for the customer, converts to current unit', async () => {
    const query = mockAdapter([
      { unit_price: 2400, unit_factor: 12, unit_id: 'carton', currency_code: 'YER', exchange_rate: 1, doc_date: '2026-12-01', doc_number: 'INV-9' },
    ]);
    const res = await getLastPartyPrice({
      companyId: 'co1',
      kind: 'customer',
      partyId: 'cust1',
      productId: 'p1',
      unitId: 'pc',
      unitFactor: 1,
    });
    expect(res?.unitPrice).toBe(200); // 2400/carton-of-12 → per piece
    expect(res?.docNumber).toBe('INV-9');
    expect(res?.source).toBe('last-sale');
    expect(res?.unitConverted).toBe(true);
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('FROM sales_invoice_lines');
    expect(sql).toContain("i.status <> 'cancelled'");
    expect(sql).toContain("CASE WHEN i.status = 'draft' THEN 1 ELSE 0 END");
    expect(params).toEqual(['co1', 'cust1', 'p1']);
  });

  it('purchase: mirrors against purchase lines + supplier', async () => {
    const query = mockAdapter([
      { unit_price: 900, unit_factor: 1, unit_id: 'pc', currency_code: 'YER', exchange_rate: 1, doc_date: '2026-12-05', doc_number: 'PINV-3' },
    ]);
    const res = await getLastPartyPrice({
      companyId: 'co1',
      kind: 'supplier',
      partyId: 'sup1',
      productId: 'p1',
      unitId: 'pc',
      unitFactor: 1,
    });
    expect(res?.unitPrice).toBe(900);
    expect(res?.source).toBe('last-purchase');
    const [sql] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('FROM purchase_invoice_lines');
    expect(sql).toContain('i.supplier_id = $2');
  });

  it('same-unit row wins over a newer other-unit row (no conversion error)', async () => {
    mockAdapter([
      { unit_price: 999, unit_factor: 1, unit_id: 'pc', currency_code: 'YER', exchange_rate: 1, doc_date: '2026-12-10', doc_number: 'INV-new' },
      { unit_price: 1200, unit_factor: 12, unit_id: 'carton', currency_code: 'YER', exchange_rate: 1, doc_date: '2026-11-01', doc_number: 'INV-old' },
    ]);
    const res = await getLastPartyPrice({
      companyId: 'co1',
      kind: 'customer',
      partyId: 'cust1',
      productId: 'p1',
      unitId: 'carton',
      unitFactor: 12,
    });
    expect(res?.unitPrice).toBe(1200);
    expect(res?.unitConverted).toBe(false);
  });

  it('returns null on no history, adapter failure, and missing ids (never throws)', async () => {
    mockAdapter([]);
    await expect(
      getLastPartyPrice({ companyId: 'co1', kind: 'customer', partyId: 'c', productId: 'p' }),
    ).resolves.toBeNull();

    vi.mocked(getDbAdapter).mockResolvedValue({
      query: vi.fn(async () => { throw new Error('db down'); }),
    } as unknown as Awaited<ReturnType<typeof getDbAdapter>>);
    await expect(
      getLastPartyPrice({ companyId: 'co1', kind: 'customer', partyId: 'c', productId: 'p' }),
    ).resolves.toBeNull();

    await expect(
      getLastPartyPrice({ companyId: '', kind: 'customer', partyId: '', productId: '' }),
    ).resolves.toBeNull();
  });
});
