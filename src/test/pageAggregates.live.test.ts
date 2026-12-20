/**
 * Live proof of the all-rows card aggregates, against a real database (PGlite
 * with the bundled migrations).
 *
 * The contract: the cards at the top of the list pages sum EVERY row matching
 * the active filters (all pages), while the table footer sums only the rows on
 * the current page. These tests request pageSize=1 so the two numbers MUST
 * disagree, and run the real API query (adapter SQL path) so the `agg_*`
 * columns are proven to execute — not just match a regex.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { webcrypto } from 'node:crypto';

vi.mock('@/core/database/adapters', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/core/database/adapters');
  const pglite = await import('@/core/database/adapters/pgliteAdapter');
  return {
    ...actual,
    getDbAdapter: async () => pglite.pgliteAdapter,
    isElectronPg: () => false,
  };
});

import { runPgliteMigrations, pgliteAdapter } from '@/core/database/adapters/pgliteAdapter';
import type { DbAdapter } from '@/core/database/adapters/types';
import { salesApi } from '@/modules/sales/api';
import { purchasesApi } from '@/modules/purchases/api';
import { accountingApi } from '@/modules/accounting/api';

const query = pgliteAdapter.query as DbAdapter['query'];
const TAG = `AGG-${Date.now()}`;

let companyId: string;
let c1: string;
let s1: string;

async function seed() {
  const company = await query(`INSERT INTO companies (name, currency) VALUES ($1, 'YER') RETURNING id`, [TAG]);
  expect(company.success, company.error).toBe(true);
  companyId = company.rows![0].id as string;

  const insCustomer = async (name: string, opening: number, active: boolean) => {
    const r = await query(
      `INSERT INTO customers (company_id, name, opening_balance, balance, is_active)
       VALUES ($1, $2, $3, $3, $4) RETURNING id`,
      [companyId, `${TAG}-${name}`, opening, active],
    );
    expect(r.success, r.error).toBe(true);
    return r.rows![0].id as string;
  };
  c1 = await insCustomer('C1', 0, true);
  await insCustomer('C2', 400, false);
  await insCustomer('C3', -300, true);

  const insSale = async (
    invoiceNumber: string,
    opts: { status: string; paymentType: string; total: number; paid?: number; deleted?: boolean },
  ) => {
    const paid = opts.paid ?? 0;
    const r = await query(
      `INSERT INTO sales_invoices
         (company_id, invoice_number, customer_id, date, subtotal, discount_amount, vat_amount,
          total_amount, paid_amount, currency_code, exchange_rate,
          base_currency_amount, base_currency_paid, status, payment_type, deleted_at, deleted_reason)
       VALUES ($1, $2, $3, '2026-01-10', $4, 0, 0, $4, $5, 'YER', 1, $4, $5, $6, $7, $8, $9)
       RETURNING id`,
      [companyId, `${TAG}-${invoiceNumber}`, c1, opts.total, paid, opts.status, opts.paymentType, opts.deleted ? new Date().toISOString() : null, opts.deleted ? 'seed' : null],
    );
    expect(r.success, r.error).toBe(true);
    return r.rows![0].id as string;
  };

  const inv1 = await insSale('S1', { status: 'posted', paymentType: 'credit', total: 1000, paid: 200 });
  await insSale('S2', { status: 'draft', paymentType: 'credit', total: 500 });
  await insSale('S3', { status: 'cancelled', paymentType: 'credit', total: 9999 });
  await insSale('S4', { status: 'posted', paymentType: 'cash', total: 300 });
  await insSale('S5', { status: 'posted', paymentType: 'credit', total: 700, deleted: true });

  // POS cash leg attached to the credit invoice — reduces the customer balance.
  const pos = await query(
    `INSERT INTO pos_payments (company_id, invoice_id, method, amount) VALUES ($1, $2, 'cash', 50)`,
    [companyId, inv1],
  );
  expect(pos.success, pos.error).toBe(true);

  const insReceipt = async (
    n: string,
    opts: { amount: number; method: string; status: string; deleted?: boolean },
  ) => {
    const r = await query(
      `INSERT INTO receipt_vouchers
         (company_id, voucher_number, date, customer_id, amount, currency_code, exchange_rate,
          base_currency_amount, payment_method, status, deleted_at, deleted_reason)
       VALUES ($1, $2, '2026-01-12', $3, $4, 'YER', 1, $4, $5, $6, $7, $8)`,
      [companyId, `${TAG}-${n}`, c1, opts.amount, opts.method, opts.status, opts.deleted ? new Date().toISOString() : null, opts.deleted ? 'seed' : null],
    );
    expect(r.success, r.error).toBe(true);
  };
  await insReceipt('RV1', { amount: 150, method: 'cash', status: 'posted' });
  await insReceipt('RV2', { amount: 100, method: 'bank', status: 'posted' });
  await insReceipt('RV3', { amount: 50, method: 'cash', status: 'draft' });
  await insReceipt('RV4', { amount: 80, method: 'cash', status: 'posted', deleted: true });

  const ret = await query(
    `INSERT INTO sales_returns (company_id, return_number, customer_id, date, total_amount, status)
     VALUES ($1, $2, $3, '2026-01-13', 25, 'posted')`,
    [companyId, `${TAG}-RET1`, c1],
  );
  expect(ret.success, ret.error).toBe(true);

  const insSupplier = async (name: string, opening: number, active: boolean) => {
    const r = await query(
      `INSERT INTO suppliers (company_id, name, opening_balance, balance, is_active)
       VALUES ($1, $2, $3, $3, $4) RETURNING id`,
      [companyId, `${TAG}-${name}`, opening, active],
    );
    expect(r.success, r.error).toBe(true);
    return r.rows![0].id as string;
  };
  s1 = await insSupplier('V1', 0, true);
  await insSupplier('V2', 250, false);

  const insPurchase = async (
    invoiceNumber: string,
    opts: { status: string; paymentType: string; total: number; paid?: number; deleted?: boolean },
  ) => {
    const paid = opts.paid ?? 0;
    const r = await query(
      `INSERT INTO purchase_invoices
         (company_id, invoice_number, supplier_id, date, subtotal, discount_amount, vat_amount,
          total_amount, paid_amount, currency_code, exchange_rate,
          base_currency_amount, base_currency_paid, status, payment_type, deleted_at, deleted_reason)
       VALUES ($1, $2, $3, '2026-01-10', $4, 0, 0, $4, $5, 'YER', 1, $4, $5, $6, $7, $8, $9)`,
      [companyId, `${TAG}-${invoiceNumber}`, s1, opts.total, paid, opts.status, opts.paymentType, opts.deleted ? new Date().toISOString() : null, opts.deleted ? 'seed' : null],
    );
    expect(r.success, r.error).toBe(true);
  };
  await insPurchase('P1', { status: 'posted', paymentType: 'credit', total: 2000, paid: 500 });
  await insPurchase('P2', { status: 'draft', paymentType: 'credit', total: 400 });
  await insPurchase('P3', { status: 'cancelled', paymentType: 'credit', total: 9999 });
  await insPurchase('P4', { status: 'posted', paymentType: 'cash', total: 600 });
  await insPurchase('P5', { status: 'posted', paymentType: 'credit', total: 300, deleted: true });

  const insPayment = async (
    n: string,
    opts: { amount: number; method: string; status: string; deleted?: boolean },
  ) => {
    const r = await query(
      `INSERT INTO payment_vouchers
         (company_id, voucher_number, date, supplier_id, amount, currency_code, exchange_rate,
          base_currency_amount, payment_method, status, deleted_at, deleted_reason)
       VALUES ($1, $2, '2026-01-12', $3, $4, 'YER', 1, $4, $5, $6, $7, $8)`,
      [companyId, `${TAG}-${n}`, s1, opts.amount, opts.method, opts.status, opts.deleted ? new Date().toISOString() : null, opts.deleted ? 'seed' : null],
    );
    expect(r.success, r.error).toBe(true);
  };
  await insPayment('PV1', { amount: 300, method: 'cash', status: 'posted' });
  await insPayment('PV2', { amount: 200, method: 'bank', status: 'posted' });
  await insPayment('PV3', { amount: 100, method: 'cash', status: 'draft' });
  await insPayment('PV4', { amount: 50, method: 'cash', status: 'posted', deleted: true });
}

describe('list cards aggregate ALL matching rows while the page shows one (live PGlite)', () => {
  beforeAll(async () => {
    Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
    await runPgliteMigrations();
    await seed();
  }, 120000);

  afterAll(async () => {
    const close = (pgliteAdapter as unknown as { close?: () => Promise<void> }).close;
    if (typeof close === 'function') await close();
  });

  it('sales invoices: card totals cover every filtered row, not the page', async () => {
    const res = await salesApi.getInvoicesPaginated(companyId, 1, 1);
    expect(res.success, res.error).toBe(true);
    const data = res.data!;
    expect(data.total).toBe(4);
    expect(data.items).toHaveLength(1);
    expect(data.aggregates).toEqual({
      total_amount: 1800,
      paid_amount: 200,
      draft_count: 1,
      posted_count: 2,
    });
    // The single visible page row cannot possibly carry the 1800 total (its
    // totalAmount is at most 1000) — proving the card is not summed client-side.
    expect(Number(data.items[0].totalAmount)).toBeLessThan(1800);
  });

  it('customers: balances come from the same ledger formula across all pages', async () => {
    const res = await salesApi.getCustomersPaginated(companyId, 1, 1);
    expect(res.success, res.error).toBe(true);
    const data = res.data!;
    expect(data.total).toBe(3);
    expect(data.items).toHaveLength(1);
    // c1 = (1000 + 500) − (150 + 100) − 50 pos cash − 25 return = 1175
    // c2 = opening 400 (inactive); c3 = opening -300 (active)
    expect(data.aggregates).toEqual({
      active_count: 2,
      total_balance: 1275,
      receivable_total: 1575,
      credit_total: 300,
    });
    // The one visible row's own balance is one customer, never the 1275 net sum.
    expect(Number(data.items[0].balance)).not.toBe(1275);
  });

  it('receipt vouchers: posted cash/bank totals and status counts span all pages', async () => {
    const res = await accountingApi.getReceiptVouchersPaginated(companyId, 1, 1);
    expect(res.success, res.error).toBe(true);
    const data = res.data!;
    expect(data.total).toBe(3);
    expect(data.items).toHaveLength(1);
    expect(data.aggregates).toEqual({
      posted_cash_amount: 150,
      posted_bank_amount: 100,
      draft_count: 1,
      posted_count: 2,
    });
  });

  it('payment vouchers: same all-pages contract on the payable side', async () => {
    const res = await accountingApi.getPaymentVouchersPaginated(companyId, 1, 1);
    expect(res.success, res.error).toBe(true);
    const data = res.data!;
    expect(data.total).toBe(3);
    expect(data.items).toHaveLength(1);
    expect(data.aggregates).toEqual({
      posted_cash_amount: 300,
      posted_bank_amount: 200,
      draft_count: 1,
      posted_count: 2,
    });
  });

  it('purchase invoices: posted total, draft count and outstanding cover all rows', async () => {
    const res = await purchasesApi.getInvoicesPaginated(companyId, 1, 1);
    expect(res.success, res.error).toBe(true);
    const data = res.data!;
    expect(data.total).toBe(4);
    expect(data.items).toHaveLength(1);
    expect(data.aggregates).toEqual({
      // P1 2000 + P4 (posted cash) 600 — every posted, non-deleted invoice
      posted_total: 2600,
      draft_count: 1,
      // P1 (2000−500) + P2 (400) + P4 (600−0) — cancelled and deleted excluded
      outstanding_amount: 2500,
    });
  });

  it('suppliers: balances come from the same ledger formula across all pages', async () => {
    const res = await purchasesApi.getSuppliersPaginated(companyId, 1, 1);
    expect(res.success, res.error).toBe(true);
    const data = res.data!;
    expect(data.total).toBe(2);
    expect(data.items).toHaveLength(1);
    // s1 = (2000 + 400) − 500 payment = 1900 ; s2 = opening 250 (inactive)
    expect(data.aggregates).toEqual({
      active_count: 1,
      total_balance: 2150,
      payable_total: 2150,
      credit_total: 0,
    });
  });

  it('filters narrow the aggregates too, not just the page', async () => {
    const draft = await salesApi.getInvoicesPaginated(companyId, 1, 1, { status: 'draft' });
    expect(draft.success, draft.error).toBe(true);
    expect(draft.data!.total).toBe(1);
    expect(draft.data!.aggregates).toEqual({
      total_amount: 500,
      paid_amount: 0,
      draft_count: 1,
      posted_count: 0,
    });

    const activeOnly = await purchasesApi.getSuppliersPaginated(companyId, 1, 1, { isActive: true });
    expect(activeOnly.success, activeOnly.error).toBe(true);
    expect(activeOnly.data!.total).toBe(1);
    expect(activeOnly.data!.aggregates).toEqual({
      active_count: 1,
      total_balance: 1900,
      payable_total: 1900,
      credit_total: 0,
    });
  });
});
