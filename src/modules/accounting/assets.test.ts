import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/core/database/adapters', () => ({
  getDbAdapter: vi.fn(),
  // The adapter module also exports isElectronPg (transport selection).
  // These tests drive the adapter fallback, so it answers false.
  isElectronPg: vi.fn(() => false),
}));

vi.mock('@/core/api', () => ({
  getNextDocumentNumber: vi.fn(),
}));

import { getDbAdapter, isElectronPg } from '@/core/database/adapters';
import { getNextDocumentNumber } from '@/core/api';
import {
  monthsElapsed,
  computeTargetAccumulated,
  periodDepreciation,
  previewDisposal,
  isFullyDepreciated,
  forecastDepreciation,
  fixedAssetsApi,
} from './assets';

// Real zod validation runs here — valid v4 UUIDs required.
const COMPANY_ID = '11111111-2222-4333-8444-555555555555';
const ASSET_ID = '22222222-3333-4444-9555-666666666666';
const USER_ID = '55555555-6666-4777-9888-999999999999';
const BOX_ID = '66666666-7777-4888-8999-000000000000';
const CASH_BOX_ID = '77777777-8888-4999-8000-111111111111';

type Row = Record<string, unknown>;
type Impl = (sql: string, params: unknown[]) => Promise<{ success: boolean; rows?: Row[]; error?: string }>;

function mockDb(impl: Impl) {
  const tx: Array<{ sql: string; params?: unknown[] }> = [];
  const adapter = {
    query: vi.fn(impl),
    transaction: vi.fn(async (queries: Array<{ sql: string; params?: unknown[] }>) => {
      for (const q of queries) {
        const r = await impl(q.sql, q.params || []);
        if (!r.success) return { success: false, error: r.error };
        tx.push(q);
      }
      return { success: true, results: tx.map(() => ({ rows: [], rowCount: 0 })) };
    }),
  };
  vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
  return { adapter, tx };
}

describe('monthsElapsed', () => {
  it('counts full months with floor semantics', () => {
    expect(monthsElapsed('2026-01-15', '2026-01-31')).toBe(0);
    expect(monthsElapsed('2026-01-15', '2026-02-15')).toBe(1);
    expect(monthsElapsed('2026-01-15', '2026-02-14')).toBe(0);
    expect(monthsElapsed('2026-01-01', '2027-01-01')).toBe(12);
    expect(monthsElapsed('2026-06-01', '2026-03-01')).toBe(0);
    // Month-end is NOT a completed month under floor counting (the monthly
    // run targets the 1st of the next month instead — see runDepreciation).
    expect(monthsElapsed('2026-01-01', '2026-12-31')).toBe(11);
    expect(monthsElapsed('2026-01-05', '2026-05-01')).toBe(3);
    // Month-end anchor: bought Jan 31, Feb 28 IS the 1-month anniversary.
    expect(monthsElapsed('2026-01-31', '2026-02-28')).toBe(1);
    expect(monthsElapsed('2026-01-31', '2026-02-27')).toBe(0);
    expect(monthsElapsed('2026-01-31', '2026-03-31')).toBe(2);
  });
});

describe('computeTargetAccumulated', () => {
  const sl = { cost: 12000, salvageValue: 0, usefulLifeMonths: 12, method: 'straight_line' as const };

  it('straight-line spreads cost evenly and caps at cost − salvage', () => {
    expect(computeTargetAccumulated(sl, '2026-01-01', '2026-04-30')).toBe(3000);
    expect(computeTargetAccumulated(sl, '2026-01-01', '2027-01-01')).toBe(12000);
    // Never exceeds the depreciable base, however late the run.
    expect(computeTargetAccumulated(sl, '2026-01-01', '2028-12-31')).toBe(12000);
    expect(computeTargetAccumulated({ ...sl, salvageValue: 2000 }, '2026-01-01', '2027-01-01')).toBe(10000);
  });

  it('declining-balance front-loads and never breaches salvage', () => {
    const db = { ...sl, method: 'declining_balance' as const };
    const m3 = computeTargetAccumulated(db, '2026-01-01', '2026-04-30');
    // DDB monthlies exceed SL monthlies early on (12000 × 2/12 = 2000 first).
    expect(m3).toBeGreaterThan(3000);
    const late = computeTargetAccumulated({ ...db, salvageValue: 1000 }, '2026-01-01', '2030-12-31');
    expect(late).toBe(11000);
  });

  it('declining-balance switch to straight-line finishes exactly at end of life', () => {
    const db = { cost: 12000, salvageValue: 1000, usefulLifeMonths: 12, method: 'declining_balance' as const };
    // Pure DDB would strand ~1,285 undepreciated at month 12; the switch
    // (max of DDB vs SL-on-remaining) lands exactly on cost − salvage.
    expect(computeTargetAccumulated(db, '2026-01-01', '2027-01-01')).toBe(11000);
    // …and stays there however late the run.
    expect(computeTargetAccumulated(db, '2026-01-01', '2029-06-01')).toBe(11000);
  });

  it('returns zero before purchase or when cost <= salvage', () => {
    expect(computeTargetAccumulated(sl, '2026-06-01', '2026-03-31')).toBe(0);
    expect(computeTargetAccumulated({ ...sl, salvageValue: 12000 }, '2026-01-01', '2026-12-31')).toBe(0);
  });
});

describe('periodDepreciation', () => {
  it('charges target minus already-posted, floored at zero', () => {
    const base = {
      cost: 12000, salvageValue: 0, usefulLifeMonths: 12, method: 'straight_line' as const,
      purchaseDate: '2026-01-01',
    };
    expect(periodDepreciation({ ...base, accumulatedDepreciation: 2000 }, '2026-04-30')).toBe(1000);
    // Over-posted (re-estimate lowered the target) never goes negative.
    expect(periodDepreciation({ ...base, accumulatedDepreciation: 99999 }, '2026-04-30')).toBe(0);
  });
});

describe('previewDisposal (pure)', () => {
  const base = {
    cost: 12000, salvageValue: 0, usefulLifeMonths: 12, method: 'straight_line' as const,
    purchaseDate: '2026-01-05', accumulatedDepreciation: 3000,
  };
  it('catches up depreciation to the disposal date before measuring gain/loss', () => {
    // 7 full months by 2026-09-01 → target 7000, catch-up 4000, NBV 5000.
    expect(previewDisposal(base, '2026-09-01', 4000)).toMatchObject({
      catchUpDepreciation: 4000,
      accumulatedAtDisposal: 7000,
      netBookValueAtDisposal: 5000,
      loss: 1000,
      gain: 0,
    });
    expect(previewDisposal(base, '2026-09-01', 8000).gain).toBe(3000);
  });

  it('isFullyDepreciated at the depreciable base', () => {
    expect(isFullyDepreciated({ cost: 12000, salvageValue: 2000, accumulatedDepreciation: 10000 })).toBe(true);
    expect(isFullyDepreciated({ cost: 12000, salvageValue: 2000, accumulatedDepreciation: 9999 })).toBe(false);
  });
});

describe('forecastDepreciation (pure)', () => {
  it('advances simulated accumulated exactly like successive runs', () => {
    const asset = {
      cost: 12000, salvageValue: 0, usefulLifeMonths: 12, method: 'straight_line' as const,
      purchaseDate: '2026-01-01', accumulatedDepreciation: 11000,
    };
    // Dec 2026 run (target 2027-01-01): last 1000. Jan 2027: fully depreciated → 0.
    expect(forecastDepreciation([asset], '2026-12-08', 2)).toEqual([
      { month: '2026-12', charge: 1000 },
      { month: '2027-01', charge: 0 },
    ]);
  });

  it('sums multiple assets per month', () => {
    const a = { cost: 12000, salvageValue: 0, usefulLifeMonths: 12, method: 'straight_line' as const, purchaseDate: '2026-01-01', accumulatedDepreciation: 0 };
    const b = { cost: 6000, salvageValue: 0, usefulLifeMonths: 12, method: 'straight_line' as const, purchaseDate: '2026-06-01', accumulatedDepreciation: 3000 };
    // From 2026-09: targetAsOf Oct 1 → a: 9×1000 = 9000 charge; b: elapsed
    // Jun→Oct = 4 months, target 2000 < posted 3000 → 0 charge. Total 9000.
    expect(forecastDepreciation([a, b], '2026-09-15', 1)).toEqual([{ month: '2026-09', charge: 9000 }]);
  });
});

describe('fixedAssetsApi CRUD guards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('createFixedAsset numbers via sequence, capitalizes with an acquisition JE, rejects salvage >= cost', async () => {
    vi.mocked(getNextDocumentNumber).mockResolvedValue({ success: true, number: 'FA-0007' } as never);
    const { adapter, tx } = mockDb(async (sql, params) => {
      if (sql.includes('FROM default_accounts')) {
        return { success: true, rows: [{ account_id: 'acc-' + String(params[1]) }] };
      }
      if (sql.includes('FROM cash_boxes')) return { success: true, rows: [{ account_id: 'acc-box' }] };
      return { success: true, rows: [] };
    });
    const res = await fixedAssetsApi.createFixedAsset({
      companyId: COMPANY_ID, nameAr: 'شاحنة', purchaseDate: '2026-01-05',
      cost: 60000, usefulLifeMonths: 60, method: 'straight_line',
      funding: { kind: 'cash', cashBoxId: CASH_BOX_ID },
    }, USER_ID);
    expect(res.success, res.success ? '' : (res as { error: string }).error).toBe(true);
    if (!res.success) return;
    expect(res.code).toBe('FA-0007');
    // Acquisition JE: Dr 12101 60000 / Cr box 60000, reference = asset code.
    const je = tx.find((q) => q.sql.includes('WITH new_tx'))!;
    expect(je).toBeDefined();
    expect(je.params?.[2]).toBe('FA-0007');
    const flat = je.params || [];
    const legs = [0, 1].map((i) => ({
      acc: String(flat[8 + i * 4]),
      debit: Number(flat[8 + i * 4 + 1]),
      credit: Number(flat[8 + i * 4 + 2]),
    }));
    expect(legs.find((l) => l.acc === 'acc-default_fixed_assets')).toMatchObject({ debit: 60000, credit: 0 });
    expect(legs.find((l) => l.acc === 'acc-box')).toMatchObject({ debit: 0, credit: 60000 });
    // Register row rides the same atomic batch.
    expect(tx.some((q) => q.sql.includes('INSERT INTO fixed_assets'))).toBe(true);
    void adapter;

    const bad = await fixedAssetsApi.createFixedAsset({
      companyId: COMPANY_ID, nameAr: 'x', purchaseDate: '2026-01-05',
      cost: 1000, salvageValue: 1000, usefulLifeMonths: 12, method: 'straight_line',
      funding: { kind: 'opening' },
    }, USER_ID);
    expect(bad.success).toBe(false);
    expect(bad.error).toMatch(/Salvage/);

    const noBox = await fixedAssetsApi.createFixedAsset({
      companyId: COMPANY_ID, nameAr: 'y', purchaseDate: '2026-01-05',
      cost: 1000, usefulLifeMonths: 12, method: 'straight_line',
      funding: { kind: 'cash' },
    }, USER_ID);
    expect(noBox.success).toBe(false);
    expect(noBox.error).toMatch(/Cash box/);
  });

  it('deleteFixedAsset refuses depreciated or disposed assets', async () => {
    mockDb(async () => ({
      success: true, rows: [{ status: 'active', accumulated_depreciation: 500 }],
    }));
    const dep = await fixedAssetsApi.deleteFixedAsset(ASSET_ID, COMPANY_ID);
    expect(dep.success).toBe(false);
    expect(dep.error).toMatch(/dispose/);

    mockDb(async () => ({
      success: true, rows: [{ status: 'disposed', accumulated_depreciation: 0 }],
    }));
    const dis = await fixedAssetsApi.deleteFixedAsset(ASSET_ID, COMPANY_ID);
    expect(dis.success).toBe(false);
  });

  it('deleteFixedAsset reverses the capitalization JE atomically (no orphan GL cost)', async () => {
    const { tx } = mockDb(async (sql, params) => {
      if (sql.includes('FROM fixed_assets')) {
        return { success: true, rows: [{ status: 'active', accumulated_depreciation: 0, code: 'FA-0001' }] };
      }
      if (sql.includes('FROM journal_entries')) {
        return {
          success: true,
          rows: [
            { account_id: 'acc-fixed', debit: 60000, credit: 0, memo: 'تكلفة FA-0001' },
            { account_id: 'acc-box', debit: 0, credit: 60000, memo: 'تمويل FA-0001' },
          ],
        };
      }
      if (sql.includes('FROM transactions')) {
        return String(params[1] || '').startsWith('REV-')
          ? { success: true, rows: [] }
          : { success: true, rows: [{ id: 't-cap' }] };
      }
      return { success: true, rows: [] };
    });
    const res = await fixedAssetsApi.deleteFixedAsset(ASSET_ID, COMPANY_ID, USER_ID);
    expect(res.success, res.success ? '' : (res as { error: string }).error).toBe(true);
    const je = tx.find((q) => q.sql.includes('WITH new_tx'))!;
    expect(je).toBeDefined();
    expect(je.params?.[2]).toBe('REV-FA-0001');
    const flat = je.params || [];
    const legs = [0, 1].map((i) => ({
      acc: String(flat[8 + i * 4]),
      debit: Number(flat[8 + i * 4 + 1]),
      credit: Number(flat[8 + i * 4 + 2]),
    }));
    // Mirror of capitalization: Cr fixed assets 60000 / Dr funding 60000.
    expect(legs.find((l) => l.acc === 'acc-fixed')).toMatchObject({ debit: 0, credit: 60000 });
    expect(legs.find((l) => l.acc === 'acc-box')).toMatchObject({ debit: 60000, credit: 0 });
    expect(tx.some((q) => q.sql.includes('DELETE FROM fixed_assets'))).toBe(true);
  });

  it('getFixedAssetsSummary aggregates the whole register server-side', async () => {
    mockDb(async (sql) => {
      void sql;
      return {
        success: true,
        rows: [{
          total_count: 40, active_count: 37, disposed_count: 3, fully_count: 5,
          warranty_soon: 2, cost_total: 900000, acc_total: 300000, nbv_total: 550000,
        }],
      };
    });
    const res = await fixedAssetsApi.getFixedAssetsSummary(COMPANY_ID);
    expect(res.success).toBe(true);
    expect(res.data).toMatchObject({
      totalCount: 40, activeCount: 37, disposedCount: 3,
      fullyDepreciatedCount: 5, warrantiesExpiringSoon: 2,
      costTotal: 900000, accumulatedTotal: 300000, nbvTotal: 550000,
    });
  });

  it('getFixedAssetsSummary uses the typed RPC surface on desktop (session company, no raw query)', async () => {
    vi.mocked(isElectronPg).mockReturnValue(true);
    const summaryRpc = vi.fn(async () => ({
      success: true,
      rows: [{
        total_count: 3, active_count: 2, disposed_count: 1, fully_count: 0,
        warranty_soon: 0, cost_total: 300, acc_total: 60, nbv_total: 240,
      }],
    }));
    (window as unknown as Record<string, unknown>).electronDB = { assets: { summary: summaryRpc } };
    try {
      const res = await fixedAssetsApi.getFixedAssetsSummary(COMPANY_ID);
      expect(res.success).toBe(true);
      expect(res.data).toMatchObject({ totalCount: 3, costTotal: 300, nbvTotal: 240 });
      expect(summaryRpc).toHaveBeenCalledWith({
        today: expect.any(String),
        in30Days: expect.any(String),
        status: null,
      });
    } finally {
      vi.mocked(isElectronPg).mockReturnValue(false);
      delete (window as unknown as Record<string, unknown>).electronDB;
    }
  });

  it('getFixedAssetsPaginated uses typed RPC count+rows on desktop', async () => {
    vi.mocked(isElectronPg).mockReturnValue(true);
    const assetRow = {
      id: ASSET_ID, company_id: COMPANY_ID, code: 'FA-1', name_ar: 'أ', purchase_date: '2026-01-01',
      cost: 100, salvage_value: 0, useful_life_months: 12, method: 'straight_line',
      accumulated_depreciation: 0, status: 'active',
    };
    const paginatedCount = vi.fn(async () => ({ success: true, rows: [{ total: 2 }] }));
    const paginatedRows = vi.fn(async () => ({ success: true, rows: [assetRow] }));
    (window as unknown as Record<string, unknown>).electronDB = {
      assets: { paginatedCount, paginatedRows },
    };
    try {
      const res = await fixedAssetsApi.getFixedAssetsPaginated(COMPANY_ID, 1, 25, { search: 'SN', status: 'active' });
      expect(res.success).toBe(true);
      if (!res.success) return;
      expect(res.data?.total).toBe(2);
      expect(res.data?.items[0]?.code).toBe('FA-1');
      expect(paginatedCount).toHaveBeenCalledWith({ status: 'active', search: 'SN' });
      expect(paginatedRows).toHaveBeenCalledWith({ status: 'active', search: 'SN', page: 1, pageSize: 25 });
    } finally {
      vi.mocked(isElectronPg).mockReturnValue(false);
      delete (window as unknown as Record<string, unknown>).electronDB;
    }
  });

  it('Phase-57: updateFixedAsset writes through the typed RPC on desktop (no raw UPDATE)', async () => {
    vi.mocked(isElectronPg).mockReturnValue(true);
    const byId = vi.fn(async () => ({
      success: true,
      rows: [{
        id: ASSET_ID, company_id: COMPANY_ID, code: 'FA-1', name_ar: 'أصل', purchase_date: '2026-01-01',
        cost: 1000, salvage_value: 100, useful_life_months: 12, method: 'straight_line',
        accumulated_depreciation: 0, status: 'active',
      }],
    }));
    const updateFixedAsset = vi.fn(async () => ({ success: true, rows: [] }));
    (window as unknown as Record<string, unknown>).electronDB = { assets: { byId, updateFixedAsset } };
    try {
      const res = await fixedAssetsApi.updateFixedAsset(ASSET_ID, COMPANY_ID, { nameAr: 'اسم جديد' }, USER_ID);
      expect(res.success).toBe(true);
      expect(updateFixedAsset).toHaveBeenCalledWith({
        id: ASSET_ID,
        data: expect.objectContaining({ nameAr: 'اسم جديد' }),
      });
    } finally {
      vi.mocked(isElectronPg).mockReturnValue(false);
      delete (window as unknown as Record<string, unknown>).electronDB;
    }
  });

  it('Phase-57: deleteFixedAsset reads via byId RPC and deletes via RPC when no capitalization JE exists', async () => {
    vi.mocked(isElectronPg).mockReturnValue(true);
    const byId = vi.fn(async () => ({
      success: true,
      rows: [{ id: ASSET_ID, status: 'active', accumulated_depreciation: 0, code: 'FA-1' }],
    }));
    const txByReference = vi.fn(async () => ({ success: true, rows: [] }));
    const deleteFixedAsset = vi.fn(async () => ({ success: true, rows: [] }));
    (window as unknown as Record<string, unknown>).electronDB = {
      assets: { byId, txByReference, deleteFixedAsset },
    };
    try {
      const res = await fixedAssetsApi.deleteFixedAsset(ASSET_ID, COMPANY_ID, USER_ID);
      expect(res.success, res.success ? '' : (res as { error?: string }).error).toBe(true);
      expect(deleteFixedAsset).toHaveBeenCalledWith({ id: ASSET_ID });
    } finally {
      vi.mocked(isElectronPg).mockReturnValue(false);
      delete (window as unknown as Record<string, unknown>).electronDB;
    }
  });

  it('updateFixedAsset locks the purchase date once depreciation posted', async () => {
    const { adapter } = mockDb(async () => ({
      success: true, rows: [{ status: 'active', accumulated_depreciation: 100 }],
    }));
    const locked = await fixedAssetsApi.updateFixedAsset(ASSET_ID, COMPANY_ID, { purchaseDate: '2026-02-01' }, USER_ID);
    expect(locked.success).toBe(false);
    expect(locked.error).toMatch(/locked/);
    // ...but life re-estimates stay editable (prospective by design).
    const ok = await fixedAssetsApi.updateFixedAsset(ASSET_ID, COMPANY_ID, { usefulLifeMonths: 72 }, USER_ID);
    expect(ok.success).toBe(true);
    expect(adapter.query).toHaveBeenCalled();
  });

  it('updateFixedAsset refuses salvage at/above stored cost', async () => {
    const queries: string[] = [];
    mockDb(async (sql) => {
      queries.push(sql);
      if (sql.includes('FROM fixed_assets')) {
        return { success: true, rows: [{ status: 'active', cost: 12000, accumulated_depreciation: 0 }] };
      }
      return { success: true, rows: [] };
    });
    const bad = await fixedAssetsApi.updateFixedAsset(ASSET_ID, COMPANY_ID, { salvageValue: 12000 }, USER_ID);
    expect(bad.success).toBe(false);
    expect(bad.error).toMatch(/Salvage/);
    expect(queries.some((q) => q.includes('UPDATE fixed_assets'))).toBe(false);
    const good = await fixedAssetsApi.updateFixedAsset(
      ASSET_ID, COMPANY_ID,
      { salvageValue: 1000, location: 'المستودع 1', custodian: 'أمين العهدة', serialNumber: 'SN-1', warrantyExpiry: '2027-01-01', notes: 'ملاحظة' },
      USER_ID
    );
    expect(good.success).toBe(true);
    const upd = queries.find((q) => q.includes('UPDATE fixed_assets'))!;
    for (const col of ['salvage_value', 'location', 'custodian', 'serial_number', 'warranty_expiry', 'notes']) {
      expect(upd).toContain(col);
    }
  });

  it('createFixedAsset persists operational fields in the same batch', async () => {
    vi.mocked(getNextDocumentNumber).mockResolvedValue({ success: true, number: 'FA-0099' } as never);
    const { tx } = mockDb(async (sql, params) => {
      if (sql.includes('FROM default_accounts')) {
        return { success: true, rows: [{ account_id: 'acc-' + String(params[1]) }] };
      }
      if (sql.includes('FROM cash_boxes')) return { success: true, rows: [{ account_id: 'acc-box' }] };
      return { success: true, rows: [] };
    });
    const res = await fixedAssetsApi.createFixedAsset({
      companyId: COMPANY_ID, nameAr: 'رافعة', purchaseDate: '2026-03-01',
      cost: 90000, usefulLifeMonths: 84, method: 'declining_balance',
      funding: { kind: 'cash', cashBoxId: CASH_BOX_ID },
      location: 'الساحة', custodian: 'سائق', serialNumber: 'SN-99', warrantyExpiry: '2028-03-01', notes: 'n',
    }, USER_ID);
    expect(res.success).toBe(true);
    const ins = tx.find((q) => q.sql.includes('INSERT INTO fixed_assets'))!;
    expect(ins.sql).toContain('location');
    expect(ins.sql).toContain('serial_number');
    const flat = ins.params || [];
    expect(flat).toContain('الساحة');
    expect(flat).toContain('SN-99');
  });

  it('getFixedAssetsPaginated searches across code/names/custodian/serial/location', async () => {
    const { adapter } = mockDb(async (sql) => {
      if (sql.includes('COUNT(*)')) return { success: true, rows: [{ total: 2 }] };
      return {
        success: true,
        rows: [
          { id: ASSET_ID, company_id: COMPANY_ID, code: 'FA-1', name_ar: 'أ', purchase_date: '2026-01-01', cost: 100, salvage_value: 0, useful_life_months: 12, method: 'straight_line', accumulated_depreciation: 0, status: 'active' },
        ],
      };
    });
    const res = await fixedAssetsApi.getFixedAssetsPaginated(COMPANY_ID, 1, 25, { search: 'SN', status: 'active' });
    expect(res.success).toBe(true);
    expect(res.data?.total).toBe(2);
    expect(res.data?.totalPages).toBe(1);
    const dataSql = String(adapter.query.mock.calls[1]?.[0] || '');
    for (const col of ['serial_number', 'custodian', 'location', 'name_ar', 'code']) {
      expect(dataSql).toContain(col);
    }
    expect(dataSql).toContain('COUNT(*) OVER()');
  });
});

describe('fixedAssetsApi.runDepreciation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const ASSET_ROW = {
    id: ASSET_ID, company_id: COMPANY_ID, code: 'FA-0001', name_ar: 'شاحنة',
    purchase_date: '2026-01-05', cost: 12000, salvage_value: 0,
    useful_life_months: 12, method: 'straight_line',
    accumulated_depreciation: 2000, status: 'active',
  };

  function runDb() {
    return mockDb(async (sql) => {
      if (sql.includes('FROM fixed_assets')) return { success: true, rows: [ASSET_ROW] };
      if (sql.includes('FROM default_accounts')) {
        return { success: true, rows: [{ account_id: 'acc-' }] };
      }
      if (sql.includes('FROM transactions')) return { success: true, rows: [] };
      return { success: true, rows: [] };
    });
  }

  it('posts one balanced JE per asset + bumps accumulated', async () => {
    const { tx } = runDb();
    // As of 2026-04-30: 3 elapsed months × 1000 = 3000 target − 2000 posted.
    const res = await fixedAssetsApi.runDepreciation(COMPANY_ID, 2026, 4, USER_ID);
    expect(res.success, res.success ? '' : (res as { error: string }).error).toBe(true);
    if (!res.success) return;
    expect(res.data?.posted).toBe(1);
    expect(res.data?.total).toBe(1000);
    const je = tx.find((q) => q.sql.includes('WITH new_tx'))!;
    const flat = je.params || [];
    expect(flat[2]).toBe('DEP-2026-04-FA-0001');
    const legs = [0, 1].map((i) => ({
      acc: String(flat[8 + i * 4]),
      debit: Number(flat[8 + i * 4 + 1]),
      credit: Number(flat[8 + i * 4 + 2]),
    }));
    expect(legs[0]).toMatchObject({ debit: 1000, credit: 0 });
    expect(legs[1]).toMatchObject({ debit: 0, credit: 1000 });
    const bump = tx.find((q) => q.sql.includes('accumulated_depreciation'))!;
    expect(Number(bump.params?.[0])).toBe(1000);
  });

  it('previewDepreciationRun reports lines without posting anything', async () => {
    const { tx } = runDb();
    const res = await fixedAssetsApi.previewDepreciationRun(COMPANY_ID, 2026, 4);
    expect(res.success, res.success ? '' : (res as { error: string }).error).toBe(true);
    if (!res.success) return;
    expect(res.data?.total).toBe(1000);
    expect(res.data?.lines).toHaveLength(1);
    expect(res.data?.lines[0]).toMatchObject({ code: 'FA-0001', charge: 1000, targetAccumulated: 3000, nbvAfter: 9000 });
    expect(tx).toHaveLength(0);
  });

  it('skips idempotently when the period reference already exists', async () => {
    const { tx } = mockDb(async (sql) => {
      if (sql.includes('FROM fixed_assets')) return { success: true, rows: [ASSET_ROW] };
      if (sql.includes('FROM default_accounts')) return { success: true, rows: [{ account_id: 'acc-' }] };
      // Batched existence probe selects `reference` (one query, not N+1).
      if (sql.includes('FROM transactions')) return { success: true, rows: [{ reference: 'DEP-2026-04-FA-0001' }] };
      return { success: true, rows: [] };
    });
    const res = await fixedAssetsApi.runDepreciation(COMPANY_ID, 2026, 4, USER_ID);
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data?.posted).toBe(0);
    expect(res.data?.skipped).toBe(1);
    expect(tx.some((q) => q.sql.includes('WITH new_tx'))).toBe(false);
  });

  it('refuses future months', async () => {
    mockDb(async () => ({ success: true, rows: [] }));
    const res = await fixedAssetsApi.runDepreciation(COMPANY_ID, 2100, 1, USER_ID);
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/future/);
  });
});

describe('fixedAssetsApi.disposeFixedAsset', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const ASSET_ROW = {
    id: ASSET_ID, company_id: COMPANY_ID, code: 'FA-0001', name_ar: 'شاحنة',
    purchase_date: '2026-01-05', cost: 12000, salvage_value: 0,
    useful_life_months: 12, method: 'straight_line',
    accumulated_depreciation: 3000, status: 'active',
  };

  function disposeDb() {
    return mockDb(async (sql, params) => {
      if (sql.includes('FROM fixed_assets')) return { success: true, rows: [ASSET_ROW] };
      if (sql.includes('FROM accounting_periods')) return { success: true, rows: [] };
      if (sql.includes('FROM default_accounts')) {
        return { success: true, rows: [{ account_id: 'acc-' + String(params[1]) }] };
      }
      if (sql.includes('FROM cash_boxes')) return { success: true, rows: [{ account_id: 'acc-box' }] };
      if (sql.includes('FROM transactions')) return { success: true, rows: [] };
      return { success: true, rows: [] };
    });
  }

  it('books catch-up depreciation to disposal date + balanced JE + terminal flip', async () => {
    const { tx } = disposeDb();
    // Stale register acc 3000, but by 2026-09-01 seven months have elapsed
    // → target 7000 (catch-up 4000), disposal NBV 5000, proceeds 7000 → gain 2000.
    const res = await fixedAssetsApi.disposeFixedAsset(
      COMPANY_ID, ASSET_ID,
      { date: '2026-09-01', proceeds: 7000, cashBoxId: BOX_ID, reason: 'sold below stale book value' },
      USER_ID
    );
    expect(res.success, res.success ? '' : (res as { error: string }).error).toBe(true);
    if (!res.success) return;
    expect(res.data?.catchUpDepreciation).toBe(4000);
    expect(res.data?.gain).toBe(2000);
    expect(res.data?.loss).toBe(0);
    const je = tx.find((q) => q.sql.includes('WITH new_tx'))!;
    const flat = je.params || [];
    const n = (flat.length - 8) / 4;
    const legs = Array.from({ length: n }, (_, i) => ({
      acc: String(flat[8 + i * 4]),
      debit: Number(flat[8 + i * 4 + 1]),
      credit: Number(flat[8 + i * 4 + 2]),
    }));
    // Dr catch-up expense 4000 + Dr accumulated cleared 7000 + Dr cash 7000
    // = Cr accumulated catch-up 4000 + Cr cost 12000 + Cr gain 2000.
    const dr = legs.reduce((s, l) => s + l.debit, 0);
    expect(dr).toBe(18000);
    expect(dr).toBe(legs.reduce((s, l) => s + l.credit, 0));
    expect(legs.find((l) => l.acc === 'acc-default_depreciation_expense')).toMatchObject({ debit: 4000 });
    expect(legs.find((l) => l.acc === 'acc-default_asset_disposal_gain')).toMatchObject({ credit: 2000 });
    const flip = tx.find((q) => q.sql.includes("status = 'disposed'"))!;
    expect(flip).toBeDefined();
  });

  it('books a loss when proceeds fall below the disposal-date NBV', async () => {
    disposeDb();
    // Disposal NBV 5000 (after catch-up), proceeds 3000 → loss 2000.
    const res = await fixedAssetsApi.disposeFixedAsset(
      COMPANY_ID, ASSET_ID,
      { date: '2026-09-01', proceeds: 3000, cashBoxId: BOX_ID, reason: 'sold below book value' },
      USER_ID
    );
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data?.loss).toBe(2000);
    expect(res.data?.gain).toBe(0);
  });

  it('books a gain when proceeds exceed NBV', async () => {
    const { tx } = disposeDb();
    // Disposal NBV 5000, proceeds 10000 → gain 5000.
    const res = await fixedAssetsApi.disposeFixedAsset(
      COMPANY_ID, ASSET_ID,
      { date: '2026-09-01', proceeds: 10000, cashBoxId: BOX_ID, reason: 'sold above book value' },
      USER_ID
    );
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data?.gain).toBe(5000);
    const je = tx.find((q) => q.sql.includes('WITH new_tx'))!;
    const flat = je.params || [];
    const n = (flat.length - 8) / 4;
    const legs = Array.from({ length: n }, (_, i) => ({
      acc: String(flat[8 + i * 4]),
      debit: Number(flat[8 + i * 4 + 1]),
      credit: Number(flat[8 + i * 4 + 2]),
    }));
    expect(legs.find((l) => l.acc === 'acc-default_asset_disposal_gain')).toMatchObject({ credit: 5000 });
  });

  it('falls back to inventory-surplus gains when the disposal key is unmapped', async () => {
    const { tx } = mockDb(async (sql, params) => {
      if (sql.includes('FROM fixed_assets')) return { success: true, rows: [ASSET_ROW] };
      if (sql.includes('FROM accounting_periods')) return { success: true, rows: [] };
      if (sql.includes('FROM default_accounts')) {
        const key = String(params[1]);
        if (key === 'default_asset_disposal_gain') return { success: true, rows: [] };
        return { success: true, rows: [{ account_id: 'acc-' + key }] };
      }
      if (sql.includes('FROM cash_boxes')) return { success: true, rows: [{ account_id: 'acc-box' }] };
      if (sql.includes('FROM transactions')) return { success: true, rows: [] };
      return { success: true, rows: [] };
    });
    const res = await fixedAssetsApi.disposeFixedAsset(
      COMPANY_ID, ASSET_ID,
      { date: '2026-09-01', proceeds: 10000, cashBoxId: BOX_ID, reason: 'legacy chart without 41902' },
      USER_ID
    );
    expect(res.success, res.success ? '' : (res as { error: string }).error).toBe(true);
    if (!res.success) return;
    const je = tx.find((q) => q.sql.includes('WITH new_tx'))!;
    const flat = je.params || [];
    const n = (flat.length - 8) / 4;
    const legs = Array.from({ length: n }, (_, i) => ({
      acc: String(flat[8 + i * 4]),
      debit: Number(flat[8 + i * 4 + 1]),
      credit: Number(flat[8 + i * 4 + 2]),
    }));
    expect(legs.find((l) => l.acc === 'acc-default_inventory_surplus')).toMatchObject({ credit: 5000 });
  });

  it('requires a cash box when proceeds exist, and refuses disposed assets', async () => {
    disposeDb();
    const noBox = await fixedAssetsApi.disposeFixedAsset(
      COMPANY_ID, ASSET_ID, { date: '2026-09-01', proceeds: 100, reason: 'missing box test' }, USER_ID
    );
    expect(noBox.success).toBe(false);
    expect(noBox.error).toMatch(/Cash box/);

    mockDb(async (sql) => {
      if (sql.includes('FROM fixed_assets')) {
        return { success: true, rows: [{ ...ASSET_ROW, status: 'disposed' }] };
      }
      return { success: true, rows: [] };
    });
    const gone = await fixedAssetsApi.disposeFixedAsset(
      COMPANY_ID, ASSET_ID, { date: '2026-09-01', reason: 'second disposal attempt' }, USER_ID
    );
    expect(gone.success).toBe(false);
    expect(gone.error).toMatch(/already disposed/);
  });
});
