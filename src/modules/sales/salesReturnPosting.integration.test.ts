import { describe, it, expect, beforeAll, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { runPgliteMigrations, pgliteAdapter } from '@/core/database/adapters/pgliteAdapter';
import { salesApi } from './api';

/**
 * Real-engine regression for the reported AI-agent failure posting a sales
 * return (SRT-0007): "missing column in journal_entries". The party-dimension
 * builders write party_type/party_id on every JE line; this proves the full
 * create → post sales-invoice → create-return → post-return flow on a fully
 * migrated PGlite database (migration 0022 applied) and that the return JE
 * lines carry the customer party.
 */

vi.mock('@/core/database/adapters', async (orig) => {
  const actual = await orig<typeof import('@/core/database/adapters')>();
  return { ...actual, isElectronPg: () => false };
});

const query = pgliteAdapter.query as (
  sql: string,
  params?: unknown[],
) => Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;

const COMPANY_NAME = `SALES-RET-PARTY-${Date.now()}`;
let companyId = '';
let userId = '';
let customerId = '';
let productId = '';
let invoiceId = '';
let returnId = '';

async function seed(): Promise<void> {
  const co = await query(`INSERT INTO companies (name, currency) VALUES ($1, 'YER') RETURNING id`, [COMPANY_NAME]);
  companyId = String(co.rows![0].id);
  const usr = await query(
    `INSERT INTO users (company_id, username, role, is_active, password_hash) VALUES ($1, 'ret_owner', 'admin', true, 'x:y:z:w') RETURNING id`,
    [companyId],
  );
  userId = String(usr.rows![0].id);
  const cust = await query(
    `INSERT INTO customers (company_id, code, name, is_active, balance) VALUES ($1, 'C-RET', 'عميل المردود', true, 0) RETURNING id`,
    [companyId],
  );
  customerId = String(cust.rows![0].id);

  const accDefs: Array<[string, string, string, string]> = [
    ['11201', 'العملاء - المدينون', 'asset', 'debit'],
    ['41101', 'إيرادات المبيعات', 'revenue', 'credit'],
    ['41103', 'مردودات المبيعات', 'revenue', 'debit'],
    ['21301', 'ضريبة القيمة المضافة المستحقة', 'liability', 'credit'],
    ['51101', 'تكلفة بضاعة مباعة', 'expense', 'debit'],
    ['11301', 'مخزون البضاعة', 'asset', 'debit'],
    ['11101', 'الصندوق', 'asset', 'debit'],
  ];
  const accByCode = new Map<string, string>();
  for (const [code, name, type, nature] of accDefs) {
    const r = await query(
      `INSERT INTO accounts (company_id, code, name_ar, type, nature, is_active) VALUES ($1, $2, $3, $4, $5, true) RETURNING id`,
      [companyId, code, name, type, nature],
    );
    accByCode.set(code, String(r.rows![0].id));
  }
  await query(
    `INSERT INTO default_accounts (company_id, function_key, account_id) VALUES
     ($1, 'default_debtors', $2), ($1, 'default_sales', $3), ($1, 'default_sales_returns', $4),
     ($1, 'default_vat_output', $5), ($1, 'default_cogs', $6), ($1, 'default_inventory', $7)`,
    [companyId, accByCode.get('11201'), accByCode.get('41101'), accByCode.get('41103'), accByCode.get('21301'), accByCode.get('51101'), accByCode.get('11301')],
  );

  const wh = await query(`INSERT INTO warehouses (company_id, name) VALUES ($1, 'الرئيسي') RETURNING id`, [companyId]);
  const prod = await query(
    `INSERT INTO products (company_id, code, name_ar, cost_price, sale_price, is_active) VALUES ($1, 'SR-1', 'صنف المردود', 40, 100, true) RETURNING id`,
    [companyId],
  );
  productId = String(prod.rows![0].id);
  await query(
    `INSERT INTO stock (company_id, product_id, warehouse_id, quantity) VALUES ($1, $2, $3, 10)`,
    [companyId, productId, wh.rows![0].id],
  );
}

describe('sales return posting on a real engine (party dimension)', () => {
  beforeAll(async () => {
    Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
    const mig = await runPgliteMigrations();
    expect(mig.success, mig.error).toBe(true);
    await seed();
  }, 240000);

  it('posts a sales invoice then a linked sales return; JE lines carry the customer party', async () => {
    const inv = await salesApi.createInvoice({
      companyId,
      invoiceNumber: 'SRT-INV-1',
      customerId,
      date: '2026-12-20',
      subtotal: 500,
      discountAmount: 0,
      vatAmount: 75,
      totalAmount: 575,
      paidAmount: 0,
      currencyCode: 'YER',
      exchangeRate: 1,
      status: 'draft',
      paymentType: 'credit',
      lines: [{ productId, quantity: 5, unitPrice: 100, lineTotal: 500 }],
    } as never, userId);
    expect(inv.success, inv.error).toBe(true);
    invoiceId = String(inv.id);

    const postedInv = await salesApi.postInvoice(invoiceId, companyId, userId);
    expect(postedInv.success, postedInv.error).toBe(true);

    const ret = await salesApi.createReturn({
      companyId,
      returnNumber: 'SRT-0007',
      invoiceId,
      customerId,
      date: '2026-12-21',
      subtotal: 200,
      vatAmount: 30,
      totalAmount: 230,
      reason: 'test return',
      status: 'draft',
      paymentType: 'credit',
      lines: [{ productId, quantity: 2, unitPrice: 100, lineTotal: 200 }],
    } as never, userId);
    expect(ret.success, ret.error).toBe(true);
    returnId = String(ret.id);

    const postedRet = await salesApi.postReturn(returnId, companyId, userId);
    expect(postedRet.success, postedRet.error).toBe(true);

    const head = await query(`SELECT status FROM sales_returns WHERE id = $1::uuid`, [returnId]);
    expect(head.rows![0].status).toBe('posted');

    const legs = await query(
      `SELECT je.party_type, je.party_id, je.debit, je.credit
         FROM journal_entries je
         JOIN transactions t ON t.id = je.transaction_id
        WHERE t.source_type = 'sales_return' AND t.source_id = $1::uuid
        ORDER BY je.id`,
      [returnId],
    );
    expect(legs.success, legs.error).toBe(true);
    expect((legs.rows || []).length).toBeGreaterThan(0);
    for (const leg of legs.rows || []) {
      expect(leg.party_type).toBe('customer');
      expect(String(leg.party_id)).toBe(customerId);
    }

    // NB: salesApi.postInvoice does not stamp source_id on its JE (pre-existing;
    // the 0021 backfill/reference fallback covers linkage) — match by reference.
    const invLegs = await query(
      `SELECT DISTINCT je.party_type, je.party_id
         FROM journal_entries je
         JOIN transactions t ON t.id = je.transaction_id
        WHERE t.reference IN ('SRT-INV-1', 'SRT-INV-1-COGS')`,
    );
    expect(invLegs.success, invLegs.error).toBe(true);
    expect((invLegs.rows || []).length).toBeGreaterThan(0);
    for (const leg of invLegs.rows || []) {
      expect(leg.party_type).toBe('customer');
      expect(String(leg.party_id)).toBe(customerId);
    }
  }, 120000);
});
