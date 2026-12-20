import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/core/database/adapters', () => ({
  getDbAdapter: vi.fn(),
  isElectronPg: vi.fn(() => false),
}));

import { inventoryApi } from './api';
import { getDbAdapter, isElectronPg } from '@/core/database/adapters';

function makeMockAdapter(
  queryImpl: (sql: string, params: unknown[]) => Promise<{ success: boolean; rows?: unknown[]; error?: string }>,
) {
  return {
    query: vi.fn(queryImpl),
    // Replays each statement so tests observe the same SQL the real engines run
    // (the actual PGlite transaction wraps them in BEGIN/COMMIT).
    transaction: vi.fn(async (queries: Array<{ sql: string; params?: unknown[] }>) => {
      const results = [];
      for (const q of queries) results.push(await queryImpl(q.sql, q.params ?? []));
      return { success: true, results };
    }),
    getProducts: vi.fn(async () => ({ success: true, data: [] })),
    createProduct: vi.fn(async () => ({ success: true, id: 'prod-1' })),
  };
}

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
const PRODUCT_ID = '22222222-2222-4222-8222-222222222222';
const UNIT_ROW_ID = '33333333-3333-4333-8333-333333333333';
const UNIT_ID = '44444444-4444-4434-8444-444444444444';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('inventoryApi.getProductUnits', () => {
  it('scopes by product AND company (no cross-tenant leak)', async () => {
    let capturedSql = '';
    let capturedParams: unknown[] = [];
    const adapter = makeMockAdapter(async (sql, params) => {
      capturedSql = sql;
      capturedParams = params;
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await inventoryApi.getProductUnits(PRODUCT_ID, COMPANY_ID);
    expect(res.success).toBe(true);
    expect(capturedSql).toMatch(/pu\.product_id = \$1::uuid AND pu\.company_id = \$2::uuid/);
    expect(capturedParams).toEqual([PRODUCT_ID, COMPANY_ID]);
  });

  it('maps catalog names onto rows', async () => {
    const adapter = makeMockAdapter(async () => ({
      success: true,
      rows: [{
        id: UNIT_ROW_ID, company_id: COMPANY_ID, product_id: PRODUCT_ID, unit_id: UNIT_ID,
        factor: '12', sale_price: '12000', purchase_price: '10000', barcode: null,
        is_base: false, is_default_sale: true, is_default_purchase: false,
        unit_name: 'كرتون', unit_name_en: 'Carton', unit_code: 'CTN',
      }],
    }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await inventoryApi.getProductUnits(PRODUCT_ID, COMPANY_ID);
    expect(res.data?.[0]).toMatchObject({
      id: UNIT_ROW_ID, unitId: UNIT_ID, unitName: 'كرتون', factor: 12,
      salePrice: 12000, isBase: false, isDefaultSale: true,
    });
  });
});

describe('inventoryApi.ensureBaseProductUnit', () => {
  it('is idempotent (WHERE NOT EXISTS)', async () => {
    let capturedSql = '';
    const adapter = makeMockAdapter(async (sql) => {
      capturedSql = sql;
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await inventoryApi.ensureBaseProductUnit(PRODUCT_ID, COMPANY_ID);
    expect(res.success).toBe(true);
    expect(capturedSql).toMatch(/NOT EXISTS \(SELECT 1 FROM product_units/);
    expect(capturedSql).toMatch(/is_base, is_default_sale, is_default_purchase/);
  });
});

describe('inventoryApi.createProductUnit', () => {
  it('rejects non-positive factor before touching the DB', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [{ id: UNIT_ROW_ID }] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await inventoryApi.createProductUnit({
      companyId: COMPANY_ID, productId: PRODUCT_ID, unitId: UNIT_ID,
      factor: 0, salePrice: 0, purchasePrice: 0, isBase: false,
      isDefaultSale: false, isDefaultPurchase: false,
    });
    expect(res.success).toBe(false);
    expect(adapter.query).not.toHaveBeenCalled();
  });

  it('inserts all 10 columns with casts', async () => {
    let capturedSql = '';
    let capturedParams: unknown[] = [];
    const adapter = makeMockAdapter(async (sql, params) => {
      capturedSql = sql;
      capturedParams = params;
      return { success: true, rows: [{ id: UNIT_ROW_ID }] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await inventoryApi.createProductUnit({
      companyId: COMPANY_ID, productId: PRODUCT_ID, unitId: UNIT_ID,
      factor: 12, salePrice: 12000, purchasePrice: 10000, isBase: false,
      isDefaultSale: true, isDefaultPurchase: false,
    });
    expect(res.success).toBe(true);
    expect(res.id).toBe(UNIT_ROW_ID);
    expect(capturedSql).toMatch(/unit_id, factor, sale_price, purchase_price, barcode, is_base, is_default_sale, is_default_purchase/);
    expect(capturedParams).toEqual([COMPANY_ID, PRODUCT_ID, UNIT_ID, 12, 12000, 10000, null, false, true, false]);
  });
});

describe('inventoryApi uniqueness handover (uq_product_units_*)', () => {
  it('create clears sibling default flags in the same transaction as the INSERT', async () => {
    const calls: string[] = [];
    const adapter = makeMockAdapter(async (sql) => {
      calls.push(sql);
      return { success: true, rows: [{ id: UNIT_ROW_ID }] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await inventoryApi.createProductUnit({
      companyId: COMPANY_ID, productId: PRODUCT_ID, unitId: UNIT_ID,
      factor: 12, salePrice: 12000, purchasePrice: 10000, isBase: false,
      isDefaultSale: true, isDefaultPurchase: false,
    });
    expect(res.success).toBe(true);
    expect(calls.length).toBe(2);
    expect(calls[0]).toMatch(/UPDATE product_units SET is_default_sale = false WHERE product_id/);
    expect(calls[1]).toMatch(/INSERT INTO product_units/);
    // one transaction, so the flag handover cannot race the partial unique index
    expect(adapter.transaction).toHaveBeenCalledTimes(1);
  });

  it('update clears sibling default flags in the same transaction as the SET', async () => {
    const calls: string[] = [];
    const adapter = makeMockAdapter(async (sql) => {
      calls.push(sql);
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await inventoryApi.updateProductUnit(UNIT_ROW_ID, COMPANY_ID, { isDefaultPurchase: true });
    expect(res.success).toBe(true);
    expect(calls.length).toBe(2);
    expect(calls[0]).toMatch(/UPDATE product_units SET is_default_purchase = false WHERE product_id = \(SELECT/);
    expect(calls[1]).toMatch(/UPDATE product_units SET .* WHERE id = .* AND company_id = /);
    expect(adapter.transaction).toHaveBeenCalledTimes(1);
  });

  it('update without flags issues a single statement', async () => {
    const calls: string[] = [];
    const adapter = makeMockAdapter(async (sql) => {
      calls.push(sql);
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await inventoryApi.updateProductUnit(UNIT_ROW_ID, COMPANY_ID, { factor: 24 });
    expect(res.success).toBe(true);
    expect(calls.length).toBe(1);
  });
});

describe('inventoryApi.deleteProductUnit', () => {
  it('refuses to delete the only unit row of a product', async () => {
    const adapter = makeMockAdapter(async () => ({
      success: true,
      rows: [{ id: UNIT_ROW_ID, is_base: true }],
    }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await inventoryApi.deleteProductUnit(UNIT_ROW_ID, COMPANY_ID);
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/only unit/);
  });

  it('deletes when siblings exist', async () => {
    const calls: string[] = [];
    const adapter = makeMockAdapter(async (sql) => {
      calls.push(sql);
      if (sql.startsWith('SELECT id, is_base')) {
        return { success: true, rows: [{ id: 'a' }, { id: UNIT_ROW_ID }] };
      }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await inventoryApi.deleteProductUnit(UNIT_ROW_ID, COMPANY_ID);
    expect(res.success).toBe(true);
    expect(calls.some((s) => s.startsWith('DELETE FROM product_units'))).toBe(true);
  });
});

describe('inventoryApi.postStockAdjustment period gates (Phase 5)', () => {
  const ADJ_ID = '55555555-5555-4555-8555-555555555555';
  const WAREHOUSE_ID = '66666666-6666-4666-8666-666666666666';

  function adjAdapter(closed: { fiscal?: boolean; tax?: boolean }) {
    const adapter = makeMockAdapter(async (sql) => {
      if (sql.includes('FROM stock_adjustments')) {
        return {
          success: true,
          rows: [{
            product_id: PRODUCT_ID,
            warehouse_id: WAREHOUSE_ID,
            system_qty: 100,
            actual_qty: 98,
            difference: -2,
            reason: 'جرد',
            date: '2026-03-10',
            unit_cost: 10,
            product_name: 'صنف',
            cost_price: 10,
          }],
        };
      }
      if (sql.includes('FROM accounting_periods')) {
        return closed.fiscal
          ? { success: true, rows: [{ id: 'p1', company_id: COMPANY_ID, year: 2026, start_date: '2026-01-01', end_date: '2026-12-31', status: 'closed', closed_at: '2027-01-01' }] }
          : { success: true, rows: [{ id: 'p1', company_id: COMPANY_ID, year: 2026, start_date: '2026-01-01', end_date: '2026-12-31', status: 'open', closed_at: null }] };
      }
      if (sql.includes('FROM tax_periods')) {
        return closed.tax
          ? { success: true, rows: [{ id: 't1', company_id: COMPANY_ID, country_code: 'YE', period_type: 'quarterly', start_date: '2026-01-01', end_date: '2026-03-31', status: 'filed', filed_at: '2026-04-05' }] }
          : { success: true, rows: [] };
      }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    return adapter;
  }

  it('refuses a closed fiscal year and books nothing', async () => {
    const adapter = adjAdapter({ fiscal: true });
    const res = await inventoryApi.postStockAdjustment(ADJ_ID, COMPANY_ID);
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/2026/);
    expect(res.error).toMatch(/مقفلة/);
    expect(adapter.transaction, 'no stock/JE write into a closed year').not.toHaveBeenCalled();
  });

  it('refuses a filed tax period and books nothing', async () => {
    const adapter = adjAdapter({ tax: true });
    const res = await inventoryApi.postStockAdjustment(ADJ_ID, COMPANY_ID);
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/الفترة الضريبية مغلقة/);
    expect(adapter.transaction).not.toHaveBeenCalled();
  });

  it('an open period does not trip the gate (posting proceeds past it)', async () => {
    adjAdapter({});
    const res = await inventoryApi.postStockAdjustment(ADJ_ID, COMPANY_ID);
    // Whatever the rest of the posting contract needs, the period gate must
    // no longer be what stops it.
    expect(res.error ?? '').not.toMatch(/مقفلة|الفترة الضريبية/);
  });
});

describe('inventoryApi.createProduct reports partial success (no silent steps)', () => {
  const CODE = 'PRD-0001';

  /** The adapter's own createProduct result is configurable per test. */
  function adapter(createResult: Record<string, unknown>, queryResult?: Record<string, unknown>) {
    const a = makeMockAdapter(async () => (queryResult || { success: true, rows: [] }) as never);
    a.createProduct = vi.fn(async () => createResult as never);
    vi.mocked(getDbAdapter).mockResolvedValue(a as never);
    return a;
  }

  const base = () => ({
    companyId: COMPANY_ID, code: CODE, nameAr: 'صنف', nameEn: 'Item',
    unit: 'قطعة', barcode: '', sku: '', salePrice: 100, costPrice: 50, isActive: true,
  } as never);

  it('passes the adapter warning through (m2m categories failed on the typed path)', async () => {
    adapter({ success: true, id: PRODUCT_ID, warning: 'تم إنشاء المنتج لكن ربط التصنيفات فشل: Permission denied' });
    const res = await inventoryApi.createProduct({ ...(base() as object), categoryIds: [UNIT_ROW_ID] } as never);
    expect(res.success).toBe(true);
    expect(res.id).toBe(PRODUCT_ID);
    expect(res.warning).toMatch(/ربط التصنيفات فشل/);
  });

  it('warns when the standard-cost follow-up UPDATE fails', async () => {
    adapter({ success: true, id: PRODUCT_ID }, { success: false, error: 'deadlock detected' });
    const res = await inventoryApi.createProduct({ ...(base() as object), standardCost: 42 } as never);
    expect(res.success).toBe(true);
    expect(res.warning).toMatch(/التكلفة المعيارية/);
  });

  it('does not claim the opening stock was posted when it was not', async () => {
    // The regression: the tool derived `openingPosted` from whether a warehouse
    // id was SUPPLIED, so it announced "posted automatically" even when the
    // movement and its journal entry never happened.
    adapter({ success: true, id: PRODUCT_ID });
    const res = await inventoryApi.createProduct({
      ...(base() as object), openingStockQty: 10, openingWarehouseId: UNIT_ROW_ID,
    } as never);
    // The mocked postProductStockOpening path cannot confirm a write, so the
    // fact must be false and the warning present.
    expect(res.openingStockPosted).toBe(false);
    expect(res.warning).toMatch(/المخزون الافتتاحي/);
  });

  it('reports no warning when nothing failed', async () => {
    adapter({ success: true, id: PRODUCT_ID });
    const res = await inventoryApi.createProduct(base());
    expect(res.success).toBe(true);
    expect(res.warning).toBeUndefined();
  });
});

describe('inventoryApi.updateProduct — m2m replacement is honest and ordered', () => {
  function tracked(failOn?: RegExp) {
    const seen: string[] = [];
    const adapter = makeMockAdapter(async (sql) => {
      seen.push(sql);
      if (failOn?.test(sql)) return { success: false, error: 'fk violation' };
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    return seen;
  }
  const first = (seen: string[], re: RegExp) => seen.findIndex((s) => re.test(s));

  it('writes the product row BEFORE swapping the category links', async () => {
    const seen = tracked();
    const res = await inventoryApi.updateProduct(PRODUCT_ID, COMPANY_ID, undefined, { categoryIds: [UNIT_ID] } as never);
    expect(res.success).toBe(true);
    expect(res.warning).toBeUndefined();
    // The previous order deleted the links first, so a failed row update left
    // the categories already swapped on a product whose edit "failed".
    expect(first(seen, /UPDATE products SET/)).toBeLessThan(first(seen, /DELETE FROM product_product_categories/));
  });

  it('fails honestly when the product row itself is not saved', async () => {
    tracked(/UPDATE products SET/);
    const res = await inventoryApi.updateProduct(PRODUCT_ID, COMPANY_ID, undefined, { categoryIds: [UNIT_ID] } as never);
    expect(res.success).toBe(false);
    // and the categories were never touched
  });

  it('surfaces a failed category re-link as a warning instead of a silent wipe', async () => {
    const seen = tracked(/INSERT INTO product_product_categories/);
    const res = await inventoryApi.updateProduct(PRODUCT_ID, COMPANY_ID, undefined, { categoryIds: [UNIT_ID] } as never);
    expect(res.success).toBe(true);
    expect(res.warning).toMatch(/التصنيفات/);
    expect(seen.some((s) => /DELETE FROM product_product_categories/.test(s))).toBe(true);
  });

  it('surfaces a failed base-unit price sync (card vs costing basis)', async () => {
    tracked(/UPDATE product_units SET/);
    const res = await inventoryApi.updateProduct(PRODUCT_ID, COMPANY_ID, undefined, { salePrice: 250 } as never);
    expect(res.success).toBe(true);
    expect(res.warning).toMatch(/الوحدة الأساسية/);
  });

  it('scopes the link deletion to the caller company', async () => {
    const seen = tracked();
    await inventoryApi.updateProduct(PRODUCT_ID, COMPANY_ID, undefined, { categoryIds: [UNIT_ID] } as never);
    // The m2m table itself has no company column, so the guard must come from
    // the sub-select — otherwise one tenant could unlink another's product.
    const del = seen.find((s) => /DELETE FROM product_product_categories/.test(s))!;
    expect(del).toMatch(/\$2 = \(SELECT company_id FROM products WHERE id = \$1\)/);
    expect(seen.find((s) => /INSERT INTO product_product_categories/.test(s))!.match(/VALUES/)).toBeTruthy();
  });
});

describe('inventoryApi.deleteProduct — referenced-product guard (FK is CASCADE)', () => {
  it('refuses and names the documents instead of cascading their lines away', async () => {
    const seen: string[] = [];
    const adapter = makeMockAdapter(async (sql) => {
      seen.push(sql);
      if (/SELECT source, count\(\*\)/.test(sql)) {
        return { success: true, rows: [{ source: 'sales_invoice_lines', count: 3 }, { source: 'quotation_lines', count: 1 }] };
      }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await inventoryApi.deleteProduct(PRODUCT_ID, COMPANY_ID);
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/sales_invoice_lines: 3/);
    expect(res.error).toMatch(/عطّل الصنف/);
    // and the DELETE must never have been sent
    expect(seen.some((s) => /^DELETE FROM products/.test(s))).toBe(false);
  });

  it('deletes when no document references the product', async () => {
    const seen: string[] = [];
    const adapter = makeMockAdapter(async (sql) => {
      seen.push(sql);
      if (/SELECT source, count\(\*\)/.test(sql)) return { success: true, rows: [] };
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await inventoryApi.deleteProduct(PRODUCT_ID, COMPANY_ID);
    expect(res.success).toBe(true);
    expect(seen.some((s) => /^DELETE FROM products/.test(s))).toBe(true);
  });

  it('probes every document-line table, company-scoped delete at the end', async () => {
    let guardSql = '';
    const adapter = makeMockAdapter(async (sql) => {
      if (/SELECT source/.test(sql)) { guardSql = sql; return { success: true, rows: [] }; }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    await inventoryApi.deleteProduct(PRODUCT_ID, COMPANY_ID);
    for (const t of ['sales_invoice_lines', 'quotation_lines', 'sales_return_lines', 'purchase_invoice_lines', 'purchase_order_lines', 'purchase_return_lines']) {
      expect(guardSql).toContain(t);
    }
  });

  it('also blocks a product that has a work order (0041)', async () => {
    let guardSql = '';
    const adapter = makeMockAdapter(async (sql) => {
      if (/SELECT source/.test(sql)) { guardSql = sql; return { success: true, rows: [{ source: 'work_orders', count: 2 }] }; }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await inventoryApi.deleteProduct(PRODUCT_ID, COMPANY_ID);
    expect(guardSql).toContain('work_orders');
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/work_orders: 2/);
  });
});

describe('inventoryApi.deleteWarehouse — refuses before orphaning stock (0040)', () => {
  function adapterReturning(rows: Array<{ source: string; count: number }>) {
    const seen: string[] = [];
    const adapter = makeMockAdapter(async (sql) => {
      seen.push(sql);
      if (/SELECT source, count\(\*\)/.test(sql)) return { success: true, rows };
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    return seen;
  }

  it('names the ledger that blocks the delete', async () => {
    const seen = adapterReturning([{ source: 'stock', count: 12 }, { source: 'stock_movements', count: 40 }]);
    const res = await inventoryApi.deleteWarehouse('11111111-1111-4111-8111-111111111111', COMPANY_ID);
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/stock: 12/);
    expect(res.error).toMatch(/عطّل المستودع/);
    expect(seen.some((s) => /^DELETE FROM warehouses/.test(s))).toBe(false);
  });

  it('probes stock, movements, adjustments and both transfer directions', async () => {
    let guard = '';
    const adapter = makeMockAdapter(async (sql) => {
      if (/SELECT source/.test(sql)) { guard = sql; return { success: true, rows: [] }; }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    await inventoryApi.deleteWarehouse('11111111-1111-4111-8111-111111111111', COMPANY_ID);
    expect(guard).toMatch(/FROM stock WHERE warehouse_id/);
    expect(guard).toMatch(/FROM stock_movements WHERE warehouse_id/);
    expect(guard).toMatch(/FROM stock_adjustments WHERE warehouse_id/);
    expect(guard).toMatch(/from_warehouse_id = \$1::uuid OR to_warehouse_id = \$1::uuid/);
    // every branch is tenant-scoped (the cross-tenant gate enforces this)
    expect(guard.match(/company_id = \$2::uuid/g)?.length).toBe(4);
  });

  it('deletes an empty warehouse', async () => {
    const seen = adapterReturning([]);
    const res = await inventoryApi.deleteWarehouse('11111111-1111-4111-8111-111111111111', COMPANY_ID);
    expect(res.success).toBe(true);
    expect(seen.some((s) => /^DELETE FROM warehouses/.test(s))).toBe(true);
  });
});

describe('inventoryApi product units — flag clearing is atomic (Phase 82c on the raw path)', () => {
  function unitAdapter(txOk: boolean) {
    const seen: string[] = [];
    const adapter = makeMockAdapter(async (sql) => {
      seen.push(sql);
      if (/INSERT INTO product_units/.test(sql)) return { success: true, rows: [{ id: UNIT_ROW_ID }] };
      return { success: true, rows: [] };
    });
    if (!txOk) adapter.transaction.mockRejectedValueOnce(new Error('unique violation'));
    else adapter.transaction.mockImplementation(async (queries: Array<{ sql: string; params?: unknown[] }>) => {
      const results = [];
      for (const q of queries) results.push(await adapter.query(q.sql, q.params ?? []));
      return { success: true, results };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    return { adapter, seen };
  }

  const flags = { isBase: true, isDefaultSale: true, isDefaultPurchase: true };

  it('createProductUnit clears the sibling flags inside the insert transaction', async () => {
    const { adapter } = unitAdapter(true);
    const res = await inventoryApi.createProductUnit({
      companyId: COMPANY_ID, productId: PRODUCT_ID, unitId: UNIT_ID,
      factor: 12, salePrice: 100, purchasePrice: 80, ...flags,
    } as never);
    expect(res.success).toBe(true);
    expect(res.id).toBe(UNIT_ROW_ID);
    const batch = adapter.transaction.mock.calls[0][0] as Array<{ sql: string }>;
    // Phase 82c: clear-then-write as separate statements raced the partial
    // unique index, and a failed insert left the product with no default unit.
    expect(batch).toHaveLength(4);
    expect(batch[0].sql).toMatch(/SET is_base = false/);
    expect(batch[1].sql).toMatch(/SET is_default_sale = false/);
    expect(batch[2].sql).toMatch(/SET is_default_purchase = false/);
    expect(batch[3].sql).toMatch(/INSERT INTO product_units/);
  });

  it('createProductUnit reports the failure instead of a phantom unit', async () => {
    unitAdapter(false);
    const res = await inventoryApi.createProductUnit({
      companyId: COMPANY_ID, productId: PRODUCT_ID, unitId: UNIT_ID,
      factor: 12, salePrice: 100, purchasePrice: 80, ...flags,
    } as never);
    expect(res.success).toBe(false);
  });

  it('updateProductUnit ships the flag clears with the row update', async () => {
    const { adapter } = unitAdapter(true);
    const res = await inventoryApi.updateProductUnit(UNIT_ROW_ID, COMPANY_ID, { isDefaultSale: true, factor: 6 } as never);
    expect(res.success).toBe(true);
    const batch = adapter.transaction.mock.calls[0][0] as Array<{ sql: string }>;
    expect(batch).toHaveLength(2);
    expect(batch[0].sql).toMatch(/SET is_default_sale = false/);
    expect(batch[1].sql).toMatch(/UPDATE product_units SET .*factor/);
  });
});

describe('inventoryApi desktop reads/writes (Phase-80)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('getProductsForSelect: desktop reads via ONE typed RPC with clamped limit', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const getProductsForSelect = vi.fn(async () => ({
      success: true,
      rows: [{ id: PRODUCT_ID, company_id: COMPANY_ID, code: 'P1', name_ar: 'منتج' }],
    }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { inventory: { getProductsForSelect } },
    });
    try {
      const res = await inventoryApi.getProductsForSelect(COMPANY_ID, { search: 'منتج', limit: 500 });
      expect(res.success).toBe(true);
      expect(getProductsForSelect).toHaveBeenCalledWith({ search: 'منتج', isActive: undefined, productTypeId: undefined, limit: 100 });
      expect(res.data?.[0]?.id).toBe(PRODUCT_ID);
      expect(adapter.query).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });

  it('getInventoryKpis: desktop aggregates in ONE RPC call', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const getInventoryKpisAggregates = vi.fn(async () => ({
      success: true,
      rows: [{ stock_value: 12345, low_stock_items: 3, warehouse_count: 2, stock_movements_count: 99 }],
    }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { inventory: { getInventoryKpisAggregates } },
    });
    try {
      const res = await inventoryApi.getInventoryKpis(COMPANY_ID);
      expect(res.success).toBe(true);
      expect(res.data).toEqual({ stockValue: 12345, lowStockItems: 3, warehouseCount: 2, stockMovementsCount: 99 });
      expect(adapter.query).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });

  it('createWarehouse: desktop insert via typed RPC', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const createWarehouse = vi.fn(async () => ({ success: true, rows: [{ id: 'wh-9' }] }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { inventory: { createWarehouse } },
    });
    try {
      const res = await inventoryApi.createWarehouse({
        companyId: COMPANY_ID, name: 'Main', code: 'WH1',
      } as never);
      expect(res.success).toBe(true);
      expect(res.id).toBe('wh-9');
      expect(createWarehouse).toHaveBeenCalledWith({ name: 'Main', code: 'WH1', branchId: null, isActive: true });
      expect(adapter.query).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });

  it('Phase-81: createStockTransfer desktop sends header+lines in ONE RPC (empty lines refused pre-call)', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const createStockTransfer = vi.fn(async () => ({ success: true, rows: [{ id: 'tr-1' }] }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { inventory: { createStockTransfer } },
    });
    const W1 = '55555555-5555-4555-8555-555555555555';
    const W2 = '66666666-6666-4666-8666-666666666666';
    try {
      const empty = await inventoryApi.createStockTransfer({
        companyId: COMPANY_ID, fromWarehouseId: W1, toWarehouseId: W2, date: '2026-06-01', lines: [],
      } as never);
      expect(empty.success).toBe(false);
      expect(createStockTransfer).not.toHaveBeenCalled();
      const res = await inventoryApi.createStockTransfer({
        companyId: COMPANY_ID, fromWarehouseId: W1, toWarehouseId: W2, date: '2026-06-01',
        lines: [{ productId: PRODUCT_ID, quantity: 5 }],
      } as never);
      expect(res.success, res.error || '').toBe(true);
      expect(res.id).toBe('tr-1');
      const sent = (createStockTransfer.mock.calls[0][0] as { header: Record<string, unknown>; lines: unknown[] });
      expect(sent.header.fromWarehouseId).toBe(W1);
      expect(sent.lines).toEqual([{ productId: PRODUCT_ID, quantity: 5 }]);
      expect(adapter.query).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });

  it('Phase-81: getStockTransferLines desktop reads via typed RPC', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const getStockTransferLines = vi.fn(async () => ({
      success: true,
      rows: [{ id: 'l1', product_id: PRODUCT_ID, quantity: 5, product_name: 'منتج' }],
    }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { inventory: { getStockTransferLines } },
    });
    const TR_ID = '77777777-7777-4777-8777-777777777777';
    try {
      const res = await inventoryApi.getStockTransferLines(TR_ID, COMPANY_ID);
      expect(res.success, res.error || '').toBe(true);
      expect(res.data?.[0]?.productId).toBe(PRODUCT_ID);
      expect(getStockTransferLines).toHaveBeenCalledWith({ transferId: TR_ID });
      expect(adapter.query).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });

  it('Phase-82: updateProduct desktop sends header + categoryIds + sync in ONE RPC and maps warnings', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const updateProduct = vi.fn(async () => ({
      success: true,
      rows: [{ warnings: ['تعذّر تحديث التصنيفات: boom'] }],
    }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { inventory: { updateProduct } },
    });
    try {
      const res = await inventoryApi.updateProduct(PRODUCT_ID, COMPANY_ID, UNIT_ROW_ID, {
        nameAr: 'جديد', costPrice: 12, categoryIds: ['cat-1'],
      } as never);
      expect(res.success).toBe(true);
      expect(res.warning).toContain('تعذّر تحديث التصنيفات');
      const sent = (updateProduct.mock.calls[0][0] as { header: Record<string, unknown>; categoryIds: unknown; sync: Record<string, unknown> });
      expect(sent.header.nameAr).toBe('جديد');
      expect(sent.header.costPrice).toBe(12);
      expect(sent.categoryIds).toEqual(['cat-1']);
      expect(sent.sync).toEqual({ costPrice: 12 });
      expect(adapter.query).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });

  it('Phase-82: createInventoryTransaction desktop sends signed delta in ONE RPC', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const createInventoryTransaction = vi.fn(async () => ({ success: true, rows: [{ id: 'mov-1' }] }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { inventory: { createInventoryTransaction } },
    });
    try {
      const res = await inventoryApi.createInventoryTransaction({
        companyId: COMPANY_ID, type: 'in', productId: PRODUCT_ID,
        warehouseId: UNIT_ID, quantity: 7, date: '2026-06-01',
      } as never);
      expect(res.success, res.error || '').toBe(true);
      expect(res.id).toBe('mov-1');
      const sent = (createInventoryTransaction.mock.calls[0][0] as Record<string, unknown>);
      expect(sent.delta).toBe(7);
      expect(sent.quantity).toBe(7);
      expect(adapter.query).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });
});
