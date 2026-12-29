import { describe, it, expect, beforeAll, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { getDbAdapter } from '@/core/database/adapters';
import { purchasesApi } from './api';

/**
 * Real-engine proof of the purchases edit-save fix (PGlite = real PostgreSQL).
 *
 * Reported bug: editing purchase invoices / purchase orders / purchase returns
 * was not saved, and PostgreSQL sometimes answered
 *   column "quantity" is of type numeric but expression is of type text
 * (a bare $N inside INSERT … SELECT … FROM (VALUES …) is typed text; every
 * slot must carry an explicit cast, otherwise the whole edit transaction rolls
 * back).
 *
 * These tests run the actual SQL the web/PGlite path sends: a successful edit
 * must swap header + lines atomically, a failed re-insert must leave the
 * previous header AND lines untouched, and a stale expectedVersion must be
 * reported as a conflict without touching anything.
 */

vi.mock('@/core/database/adapters', async (orig) => {
  const actual = await orig<typeof import('@/core/database/adapters')>();
  return { ...actual, isElectronPg: () => false };
});

const query = (await import('@/core/database/adapters/pgliteAdapter')).pgliteAdapter.query as (
  sql: string,
  params?: unknown[],
) => Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;

const COMPANY_NAME = `TX-PUR-ATOMIC-${Date.now()}`;

let companyId = '';
let userId = '';
let supplierId = '';
let productA = '';
let productB = '';
let invoiceId = '';
let orderId = '';
let returnId = '';

async function seed(): Promise<void> {
  const co = await query(`INSERT INTO companies (name, currency) VALUES ($1, 'YER') RETURNING id`, [COMPANY_NAME]);
  companyId = String(co.rows![0].id);

  const usr = await query(
    `INSERT INTO users (company_id, username, role, is_active, password_hash) VALUES ($1, 'pur_owner', 'admin', true, 'x:y:z:w') RETURNING id`,
    [companyId],
  );
  userId = String(usr.rows![0].id);

  const sup = await query(
    `INSERT INTO suppliers (company_id, code, name, is_active) VALUES ($1, 'TX-S1', 'مورد ذرّية', true) RETURNING id`,
    [companyId],
  );
  supplierId = String(sup.rows![0].id);

  for (const [code, name] of [['TX-PP1', 'صنف شراء أ'], ['TX-PP2', 'صنف شراء ب']]) {
    const p = await query(
      `INSERT INTO products (company_id, code, name_ar, cost_price, sale_price, is_active) VALUES ($1, $2, $3, 10, 100, true) RETURNING id`,
      [companyId, code, name],
    );
    if (code === 'TX-PP1') productA = String(p.rows![0].id);
    else productB = String(p.rows![0].id);
  }

  const inv = await purchasesApi.createInvoice({
    companyId,
    supplierId,
    invoiceNumber: 'TX-PI-1',
    date: '2026-09-24',
    dueDate: '2026-10-24',
    subtotal: 100,
    discountAmount: 0,
    vatAmount: 0,
    totalAmount: 100,
    paidAmount: 0,
    status: 'draft',
    paymentType: 'credit',
    lines: [{ productId: productA, quantity: 1, unitPrice: 100, lineTotal: 100 }],
  } as never, userId);
  expect(inv.success, inv.error).toBe(true);
  invoiceId = String(inv.id);

  const ord = await purchasesApi.createOrder({
    companyId,
    supplierId,
    orderNumber: 'TX-PO-1',
    date: '2026-09-24',
    totalAmount: 100,
    status: 'draft',
    paymentType: 'credit',
    lines: [{ productId: productA, quantity: 1, unitPrice: 100, lineTotal: 100 }],
  } as never, userId);
  expect(ord.success, ord.error).toBe(true);
  orderId = String(ord.id);

  const ret = await purchasesApi.createReturn({
    companyId,
    supplierId,
    returnNumber: 'TX-PR-1',
    date: '2026-09-24',
    subtotal: 100,
    vatAmount: 0,
    totalAmount: 100,
    reason: 'test',
    status: 'draft',
    lines: [{ productId: productA, quantity: 1, unitPrice: 100, lineTotal: 100 }],
  } as never, userId);
  expect(ret.success, ret.error).toBe(true);
  returnId = String(ret.id);
}

async function invoiceSnapshot() {
  const head = await query(
    `SELECT total_amount, doc_version FROM purchase_invoices WHERE id = $1::uuid AND company_id = $2::uuid`,
    [invoiceId, companyId],
  );
  const lines = await query(
    `SELECT product_id, quantity, unit_price, base_quantity, unit_factor FROM purchase_invoice_lines WHERE invoice_id = $1::uuid ORDER BY product_id`,
    [invoiceId],
  );
  return { head: head.rows![0] as Record<string, unknown>, lines: (lines.rows || []) as Record<string, unknown>[] };
}

async function orderSnapshot() {
  const head = await query(
    `SELECT total_amount, status, doc_version FROM purchase_orders WHERE id = $1::uuid AND company_id = $2::uuid`,
    [orderId, companyId],
  );
  const lines = await query(
    `SELECT product_id, quantity, unit_price, base_quantity, unit_factor FROM purchase_order_lines WHERE order_id = $1::uuid ORDER BY product_id`,
    [orderId],
  );
  return { head: head.rows![0] as Record<string, unknown>, lines: (lines.rows || []) as Record<string, unknown>[] };
}

async function returnSnapshot() {
  const head = await query(
    `SELECT total_amount, status, doc_version FROM purchase_returns WHERE id = $1::uuid AND company_id = $2::uuid`,
    [returnId, companyId],
  );
  const lines = await query(
    `SELECT product_id, description, quantity, unit_price, base_quantity, unit_factor FROM purchase_return_lines WHERE return_id = $1::uuid ORDER BY product_id`,
    [returnId],
  );
  return { head: head.rows![0] as Record<string, unknown>, lines: (lines.rows || []) as Record<string, unknown>[] };
}

beforeAll(async () => {
  // src/test/setup.ts replaces crypto.randomUUID with a non-UUID string; a real
  // engine rejects it on any uuid column.
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
  void getDbAdapter;
  await seed();
}, 180_000);

describe('purchases edit saves on a real engine (PGlite)', () => {
  it('updateInvoice: a successful edit swaps header + lines with the unit snapshot', async () => {
    const before = await invoiceSnapshot();
    expect(before.lines).toHaveLength(1);

    const res = await purchasesApi.updateInvoice(invoiceId, companyId, {
      companyId,
      totalAmount: 250,
      lines: [
        { productId: productB, quantity: 2, unitPrice: 100, lineTotal: 200 },
        { productId: productA, quantity: 1, unitPrice: 50, lineTotal: 50 },
      ],
    } as never);
    expect(res.success, res.error).toBe(true);

    const after = await invoiceSnapshot();
    expect(Number(after.head.total_amount)).toBe(250);
    expect(after.lines).toHaveLength(2);
    const lineB = after.lines.find((l) => l.product_id === productB);
    expect(lineB).toBeTruthy();
    expect(Number(lineB!.quantity)).toBe(2);
    expect(Number(lineB!.unit_price)).toBe(100);
    expect(Number(lineB!.base_quantity)).toBe(2);
    expect(Number(lineB!.unit_factor)).toBe(1);
    expect(Number(after.head.doc_version)).toBe(Number(before.head.doc_version) + 1);
  }, 60_000);

  it('updateInvoice: a failed line re-insert rolls the whole edit back (no stale header, no lost lines)', async () => {
    const before = await invoiceSnapshot();
    expect(before.lines).toHaveLength(2);

    // currency_code is varchar(3) — a 4-character code violates the column on
    // a real engine, so the line insert fails AFTER the header UPDATE and the
    // DELETE inside the same transaction.
    const res = await purchasesApi.updateInvoice(invoiceId, companyId, {
      companyId,
      totalAmount: 999,
      lines: [
        { productId: productA, quantity: 1, unitPrice: 999, lineTotal: 999, currencyCode: 'YERX' },
      ],
    } as never);
    expect(res.success).toBe(false);

    const after = await invoiceSnapshot();
    expect(after.lines).toHaveLength(before.lines.length);
    expect(Number(after.head.total_amount)).toBe(Number(before.head.total_amount));
    expect(Number(after.head.doc_version)).toBe(Number(before.head.doc_version));
  }, 60_000);

  it('updateInvoice: a stale expectedVersion is reported as a conflict and changes nothing', async () => {
    const before = await invoiceSnapshot();

    const res = await purchasesApi.updateInvoice(invoiceId, companyId, {
      companyId,
      totalAmount: 777,
      expectedVersion: 1,
      lines: [{ productId: productA, quantity: 1, unitPrice: 777, lineTotal: 777 }],
    } as never);
    expect(res.success).toBe(false);
    expect(String(res.error)).toMatch(/modified by another user/i);

    const after = await invoiceSnapshot();
    expect(after.lines).toHaveLength(before.lines.length);
    expect(Number(after.head.total_amount)).toBe(Number(before.head.total_amount));
    expect(Number(after.head.doc_version)).toBe(Number(before.head.doc_version));
  }, 60_000);

  it('updateOrder: a successful edit swaps lines; a failed re-insert leaves header + lines intact', async () => {
    const before = await orderSnapshot();
    expect(before.lines).toHaveLength(1);

    // Content edits are draft-only (status transitions stay separate): swap
    // the lines while draft, THEN send — and a later content edit on the sent
    // order must be refused with header + lines untouched.
    const ok = await purchasesApi.updateOrder(orderId, companyId, {
      companyId,
      totalAmount: 250,
      lines: [
        { productId: productB, quantity: 2, unitPrice: 100, lineTotal: 200 },
        { productId: productA, quantity: 1, unitPrice: 50, lineTotal: 50 },
      ],
    } as never);
    expect(ok.success, ok.error).toBe(true);
    const afterOk = await orderSnapshot();
    expect(Number(afterOk.head.total_amount)).toBe(250);
    expect(afterOk.lines).toHaveLength(2);
    expect(afterOk.head.status).toBe('draft');

    const sent = await purchasesApi.updateOrder(orderId, companyId, { status: 'sent' } as never);
    expect(sent.success, sent.error).toBe(true);
    expect((await orderSnapshot()).head.status).toBe('sent');

    const lockedEdit = await purchasesApi.updateOrder(orderId, companyId, {
      companyId,
      totalAmount: 300,
      lines: [{ productId: productA, quantity: 1, unitPrice: 300, lineTotal: 300 }],
    } as never);
    expect(lockedEdit.success).toBe(false);
    const afterLocked = await orderSnapshot();
    expect(Number(afterLocked.head.total_amount)).toBe(250);
    expect(afterLocked.lines).toHaveLength(2);
    expect(afterLocked.head.status).toBe('sent');

    const bad = await purchasesApi.updateOrder(orderId, companyId, {
      companyId,
      totalAmount: 999,
      lines: [{ productId: 'not-a-uuid', quantity: 1, unitPrice: 999, lineTotal: 999 }],
    } as never);
    expect(bad.success).toBe(false);

    const afterBad = await orderSnapshot();
    expect(afterBad.lines).toHaveLength(2);
    expect(Number(afterBad.head.total_amount)).toBe(250);
  }, 60_000);

  it('updateReturn: a successful edit swaps lines; a failed re-insert leaves header + lines intact', async () => {
    const before = await returnSnapshot();
    expect(before.lines).toHaveLength(1);

    const ok = await purchasesApi.updateReturn(returnId, companyId, {
      companyId,
      totalAmount: 250,
      lines: [
        { productId: productB, quantity: 2, unitPrice: 100, lineTotal: 200, description: 'كرتونة' },
        { productId: productA, quantity: 1, unitPrice: 50, lineTotal: 50 },
      ],
    } as never);
    expect(ok.success, ok.error).toBe(true);
    let after = await returnSnapshot();
    expect(Number(after.head.total_amount)).toBe(250);
    expect(after.lines).toHaveLength(2);
    const lineB = after.lines.find((l) => l.product_id === productB);
    expect(String(lineB!.description)).toBe('كرتونة');

    const bad = await purchasesApi.updateReturn(returnId, companyId, {
      companyId,
      totalAmount: 999,
      lines: [{ productId: 'not-a-uuid', quantity: 1, unitPrice: 999, lineTotal: 999 }],
    } as never);
    expect(bad.success).toBe(false);

    after = await returnSnapshot();
    expect(after.lines).toHaveLength(2);
    expect(Number(after.head.total_amount)).toBe(250);
  }, 60_000);
});
