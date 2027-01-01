import { describe, it, expect, beforeAll, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { runPgliteMigrations, pgliteAdapter } from '@/core/database/adapters/pgliteAdapter';
import { salesApi } from './api';
import { purchasesApi } from '@/modules/purchases/api';
import { searchTools } from '@/modules/ai/tools/searchTools';
import type { ToolContext } from '@/modules/ai/types';

/**
 * Real-engine regression for manual-JE party effects (2027-01-01
 * attached-chat audit): a discount JE tagged to a customer never appeared
 * in the customer's statement because getCustomerStatement unions only
 * documents (opening/invoices/returns/receipts). The JE legs tagged with
 * the party dimension now enter BOTH party statements under strict rules:
 *  - transaction POSTED (drafts never move a statement),
 *  - MANUAL entries only (source_type NULL or 'manual_journal') — system
 *    document JEs are already carried by their document legs, so including
 *    them would double-count,
 *  - balance-sheet accounts only (asset/liability) — P&L legs tagged for
 *    analytics slicing (e.g. discount-allowed) must not move the balance.
 */

vi.mock('@/core/database/adapters', async (orig) => {
  const actual = await orig<typeof import('@/core/database/adapters')>();
  return { ...actual, isElectronPg: () => false };
});

const query = pgliteAdapter.query as (
  sql: string,
  params?: unknown[],
) => Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;

const stamp = Date.now();
const CUSTOMER_NAME = `عميل القيود اليدوية ${stamp}`;
let companyId = '';
let customerId = '';
let supplierId = '';
let debtorsId = '';
let discountId = '';
let revenueId = '';
let creditorsId = '';
let cashId = '';
let manualPostedTxId = '';
let supplierManualTxId = '';

async function insertTx(
  reference: string,
  status: string,
  sourceType: string | null,
  lines: Array<{ accountId: string; debit: number; credit: number; partyType?: string; partyId?: string }>,
): Promise<string> {
  const total = lines.reduce((s, l) => s + l.debit, 0);
  const tx = await query(
    `INSERT INTO transactions (company_id, date, reference, description, total_amount, status, source_type, source_id)
     VALUES ($1, '2026-12-20', $2, 'قيد اختبار', $3, $4, $5, NULL) RETURNING id`,
    [companyId, reference, total, status, sourceType],
  );
  expect(tx.success, tx.error).toBe(true);
  const txId = String(tx.rows![0].id);
  for (const l of lines) {
    const ins = await query(
      `INSERT INTO journal_entries (transaction_id, account_id, debit, credit, company_id, party_type, party_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [txId, l.accountId, l.debit, l.credit, companyId, l.partyType ?? null, l.partyId ?? null],
    );
    expect(ins.success, ins.error).toBe(true);
  }
  return txId;
}

describe('party statements include manual JE legs (real engine)', () => {
  beforeAll(async () => {
    Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
    const mig = await runPgliteMigrations();
    expect(mig.success, mig.error).toBe(true);

    const co = await query(`INSERT INTO companies (name, currency) VALUES ($1, 'YER') RETURNING id`, [`PARTY-JE-${stamp}`]);
    companyId = String(co.rows![0].id);

    const accDefs: Array<[string, string, string, string]> = [
      ['11201', 'المدينون التجاريون', 'asset', 'debit'],
      ['41201', 'خصم مسموح به', 'revenue', 'debit'],
      ['41101', 'إيرادات المبيعات', 'revenue', 'credit'],
      ['21101', 'الدائنون التجاريون', 'liability', 'credit'],
      ['11101', 'الصندوق', 'asset', 'debit'],
    ];
    const byCode = new Map<string, string>();
    for (const [code, name, type, nature] of accDefs) {
      const r = await query(
        `INSERT INTO accounts (company_id, code, name_ar, type, nature, is_active) VALUES ($1, $2, $3, $4, $5, true) RETURNING id`,
        [companyId, code, name, type, nature],
      );
      expect(r.success, r.error).toBe(true);
      byCode.set(code, String(r.rows![0].id));
    }
    debtorsId = byCode.get('11201')!;
    discountId = byCode.get('41201')!;
    revenueId = byCode.get('41101')!;
    creditorsId = byCode.get('21101')!;
    cashId = byCode.get('11101')!;

    const cu = await query(
      `INSERT INTO customers (company_id, code, name, is_active, balance) VALUES ($1, $2, $3, true, 0) RETURNING id`,
      [companyId, `PJ-C-${stamp}`, CUSTOMER_NAME],
    );
    expect(cu.success, cu.error).toBe(true);
    customerId = String(cu.rows![0].id);

    const su = await query(
      `INSERT INTO suppliers (company_id, code, name, is_active, balance) VALUES ($1, $2, $3, true, 0) RETURNING id`,
      [companyId, `PJ-S-${stamp}`, `مورد القيود ${stamp}`],
    );
    expect(su.success, su.error).toBe(true);
    supplierId = String(su.rows![0].id);

    // The audit scenario: 800 discount settlement for the customer.
    // Manual (legacy NULL source), POSTED, party on BOTH legs — only the
    // balance-sheet (debtors) leg may move the statement.
    manualPostedTxId = await insertTx(`JE-MAN-${stamp}`, 'posted', null, [
      { accountId: discountId, debit: 800, credit: 0, partyType: 'customer', partyId: customerId },
      { accountId: debtorsId, debit: 0, credit: 800, partyType: 'customer', partyId: customerId },
    ]);
    // Manual DRAFT — must never appear.
    await insertTx(`JE-DRAFT-${stamp}`, 'draft', 'manual_journal', [
      { accountId: discountId, debit: 500, credit: 0, partyType: 'customer', partyId: customerId },
      { accountId: debtorsId, debit: 0, credit: 500, partyType: 'customer', partyId: customerId },
    ]);
    // System document JE — must NOT double-count with the document legs.
    await insertTx(`JE-SYS-${stamp}`, 'posted', 'sales_invoice', [
      { accountId: debtorsId, debit: 5000, credit: 0, partyType: 'customer', partyId: customerId },
      { accountId: revenueId, debit: 0, credit: 5000, partyType: 'customer', partyId: customerId },
    ]);
    // Supplier manual settlement: Dr creditors (party) / Cr cash.
    supplierManualTxId = await insertTx(`JE-SUP-${stamp}`, 'posted', 'manual_journal', [
      { accountId: creditorsId, debit: 1200, credit: 0, partyType: 'supplier', partyId: supplierId },
      { accountId: cashId, debit: 0, credit: 1200 },
    ]);
  }, 240_000);

  it('customer statement shows ONLY the manual posted balance-sheet leg', async () => {
    const res = await salesApi.getCustomerStatement(customerId, companyId);
    expect(res.success, res.error).toBe(true);
    const rows = res.data!;
    expect(rows).toHaveLength(1);
    expect(rows[0].documentType).toBe('قيد يومي');
    expect(String(rows[0].documentNumber)).toMatch(/^JE-MAN-/);
    expect(rows[0].notes).toBe('قيد اختبار');
    expect(Number(rows[0].credit)).toBe(800);
    expect(Number(rows[0].debit)).toBe(0);
    expect(Number(rows[0].balance)).toBe(-800);
  });

  it('supplier statement shows the manual journal leg as type journal', async () => {
    const res = await purchasesApi.getSupplierStatement(supplierId, companyId);
    expect(res.success, res.error).toBe(true);
    const rows = res.data!;
    expect(rows).toHaveLength(1);
    expect(rows[0].type).toBe('journal');
    expect(String(rows[0].documentNumber)).toMatch(/^JE-SUP-/);
    expect(rows[0].description).toBe('قيد اختبار');
    expect(Number(rows[0].debit)).toBe(1200);
    expect(Number(rows[0].balance)).toBe(-1200);
  });

  it('aging queries execute with the manual JE legs included', async () => {
    const ar = await salesApi.getCustomerArAging(companyId);
    expect(ar.success, ar.error).toBe(true);
    const ap = await purchasesApi.getApAging(supplierId, companyId);
    expect(ap.success, ap.error).toBe(true);
  });

  it('search.journal_entries finds the JE by party name and by partyId (no duplicate creation)', async () => {
    const tool = searchTools.find((t) => t.name === 'search.journal_entries');
    expect(tool).toBeTruthy();
    const ctx: ToolContext = { companyId, userId: '00000000-0000-0000-0000-000000000099' };

    const byName = (await tool!.execute({ query: CUSTOMER_NAME }, ctx)) as {
      matches: Array<{ id: string }>;
    };
    expect(byName.matches.some((m) => m.id === manualPostedTxId)).toBe(true);

    const byParty = (await tool!.execute({ partyId: customerId, partyType: 'customer' }, ctx)) as {
      matches: Array<{ id: string }>;
    };
    expect(byParty.matches.some((m) => m.id === manualPostedTxId)).toBe(true);

    const bySupplier = (await tool!.execute({ partyId: supplierId, partyType: 'supplier' }, ctx)) as {
      matches: Array<{ id: string }>;
    };
    expect(bySupplier.matches.some((m) => m.id === supplierManualTxId)).toBe(true);
  }, 180_000);
});
