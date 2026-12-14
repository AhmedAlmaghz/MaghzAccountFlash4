import { describe, it, expect, beforeAll, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { pgliteAdapter, runPgliteMigrations } from '@/core/database/adapters/pgliteAdapter';
import { getLastPartyPrice } from './lastPartyPrice';

/**
 * Live-schema reproduction (2026-12-14 report: last-price autofill "does
 * not work" in sales/purchases). Runs the REAL query against a migrated
 * PGlite database seeded through the app's own seed path.
 */
vi.mock('@/core/database/adapters', async () => {
  const actual = await import('@/core/database/adapters/pgliteAdapter');
  return {
    getDbAdapter: async () => actual.pgliteAdapter,
    isElectronPg: () => false,
  };
});

describe('getLastPartyPrice against live schema (integration)', () => {
  let companyId = '';
  let customerId = '';
  let supplierId = '';
  let productId = '';

  beforeAll(async () => {
    Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
    const mig = await runPgliteMigrations();
    expect(mig.success, mig.error).toBe(true);
    const seed = await pgliteAdapter.seedDefault('admin1234');
    expect(seed.success, (seed as { error?: string }).error).toBe(true);

    const co = await pgliteAdapter.query('SELECT id FROM companies LIMIT 1');
    companyId = String((co.rows?.[0] as { id: string }).id);
    expect(companyId).toBeTruthy();

    const cust = await pgliteAdapter.query(
      `INSERT INTO customers (company_id, code, name, is_active) VALUES ($1, 'CUST-LP', 'عميل الاختبار', true) RETURNING id`,
      [companyId],
    );
    expect(cust.success, cust.error).toBe(true);
    customerId = String((cust.rows?.[0] as { id: string }).id);

    const supp = await pgliteAdapter.query(
      `INSERT INTO suppliers (company_id, code, name, is_active) VALUES ($1, 'SUP-LP', 'مورد الاختبار', true) RETURNING id`,
      [companyId],
    );
    expect(supp.success, supp.error).toBe(true);
    supplierId = String((supp.rows?.[0] as { id: string }).id);

    const prod = await pgliteAdapter.query(
      `INSERT INTO products (company_id, code, name_ar, unit, cost_price, sale_price, is_active)
       VALUES ($1, 'PRD-LP', 'صنف الاختبار', 'حبة', 80, 100, true) RETURNING id`,
      [companyId],
    );
    expect(prod.success, prod.error).toBe(true);
    productId = String((prod.rows?.[0] as { id: string }).id);
  }, 180000);

  it('finds the last POSTED sale price for the customer', async () => {
    const inv = await pgliteAdapter.query(
      `INSERT INTO sales_invoices (company_id, invoice_number, customer_id, date, subtotal, discount_amount, vat_amount, total_amount, paid_amount, currency_code, exchange_rate, base_currency_amount, base_currency_paid, status, payment_type)
       VALUES ($1, 'INV-LP-1', $2, '2026-11-01', 250, 0, 0, 250, 0, 'YER', 1, 250, 0, 'posted', 'credit') RETURNING id`,
      [companyId, customerId],
    );
    expect(inv.success, inv.error).toBe(true);
    const invId = String((inv.rows?.[0] as { id: string }).id);
    const line = await pgliteAdapter.query(
      `INSERT INTO sales_invoice_lines (invoice_id, product_id, quantity, unit_price, line_total, currency_code, exchange_rate, base_currency_line_total, unit_factor, base_quantity)
       VALUES ($1, $2, 1, 250, 250, 'YER', 1, 250, 1, 1) RETURNING id`,
      [invId, productId],
    );
    expect(line.success, line.error).toBe(true);

    const res = await getLastPartyPrice({
      companyId, kind: 'customer', partyId: customerId, productId, unitFactor: 1,
    });
    expect(res?.unitPrice).toBe(250);
    expect(res?.docNumber).toBe('INV-LP-1');
  });

  it('draft-only purchase history: posted-only policy currently yields null', async () => {
    const inv = await pgliteAdapter.query(
      `INSERT INTO purchase_invoices (company_id, invoice_number, supplier_id, date, subtotal, discount_amount, vat_amount, total_amount, paid_amount, currency_code, exchange_rate, base_currency_amount, base_currency_paid, status, payment_type)
       VALUES ($1, 'PINV-LP-1', $2, '2026-11-05', 90, 0, 0, 90, 0, 'YER', 1, 90, 0, 'draft', 'credit') RETURNING id`,
      [companyId, supplierId],
    );
    expect(inv.success, inv.error).toBe(true);
    const invId = String((inv.rows?.[0] as { id: string }).id);
    const line = await pgliteAdapter.query(
      `INSERT INTO purchase_invoice_lines (invoice_id, product_id, quantity, unit_price, line_total, currency_code, exchange_rate, base_currency_line_total, unit_factor, base_quantity)
       VALUES ($1, $2, 1, 90, 90, 'YER', 1, 90, 1, 1) RETURNING id`,
      [invId, productId],
    );
    expect(line.success, line.error).toBe(true);

    const res = await getLastPartyPrice({
      companyId, kind: 'supplier', partyId: supplierId, productId, unitFactor: 1,
    });
    // Today: drafts are excluded → null (card default wins downstream).
    // After the tier fix this must resolve the draft price when no
    // posted history exists.
    expect(res?.unitPrice).toBe(90);
  });
});
