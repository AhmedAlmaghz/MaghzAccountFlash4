import { describe, expect, it } from 'vitest';
import { createStockAdjustmentSchema } from './validation';

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
const PRODUCT_ID = '22222222-2222-4222-8222-222222222222';
const WAREHOUSE_ID = '33333333-3333-4333-8333-333333333333';

const base = {
  companyId: COMPANY_ID,
  date: '2026-12-02',
  warehouseId: WAREHOUSE_ID,
  systemQty: 10,
  actualQty: 8,
  difference: -2,
  unitCost: 5,
  reason: 'جرد',
  status: 'draft' as const,
  productId: PRODUCT_ID,
};

describe('createStockAdjustmentSchema', () => {
  it('accepts negative header difference (shortage)', () => {
    const result = createStockAdjustmentSchema.safeParse(base);
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.difference).toBe(-2);
  });

  it('accepts signed per-line difference including shortage and surplus', () => {
    const result = createStockAdjustmentSchema.safeParse({
      ...base,
      productId: undefined,
      difference: -3,
      lines: [
        { productId: PRODUCT_ID, warehouseId: WAREHOUSE_ID, systemQty: 5, actualQty: 3, difference: -2, unitCost: 5 },
        { productId: PRODUCT_ID, warehouseId: WAREHOUSE_ID, systemQty: 4, actualQty: 5, difference: 1, unitCost: 5 },
      ],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.lines?.[0]?.difference).toBe(-2);
      expect(result.data.lines?.[1]?.difference).toBe(1);
    }
  });

  it('still rejects negative quantities and costs', () => {
    const result = createStockAdjustmentSchema.safeParse({
      ...base,
      systemQty: -1,
      actualQty: -1,
      unitCost: -1,
      difference: -1,
    });
    expect(result.success).toBe(false);
  });

  it('accepts small signed differences on 4-decimal grid', () => {
    const result = createStockAdjustmentSchema.safeParse({ ...base, difference: -0.0001 });
    expect(result.success).toBe(true);
  });
});
