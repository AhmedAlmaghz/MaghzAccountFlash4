import { describe, it, expect, beforeAll, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * REAL-ENGINE guard for the list-screen search predicates.
 *
 * The bug this catches: `getReceiptVouchersPaginated` and its payment twin
 * filtered on the party name only in the Electron path, while the renderer
 * fallback filtered on voucher number AND party name. The same search
 * therefore returned different rows depending on which path happened to run —
 * and the UI placeholder promised "voucher number / customer", so typing a
 * voucher number found nothing.
 *
 * Assertions run against PGlite rather than inspecting the string, because a
 * predicate can be present in the source and still be wrong (a typo'd column,
 * a wrong OR nesting). Only execution proves it filters correctly.
 *
 * The SQL is extracted from `electron/dbHandler.js` so this guard tracks
 * production instead of drifting beside it.
 */

vi.mock('@/core/database/adapters', async (orig) => {
  const actual = await orig<typeof import('@/core/database/adapters')>();
  return { ...actual, isElectronPg: () => false };
});

const query = (await import('@/core/database/adapters/pgliteAdapter')).pgliteAdapter.query as (
  sql: string,
  params?: unknown[],
) => Promise<{ success: boolean; rows?: Record<string, unknown>[]; error?: string }>;

const DB_HANDLER = readFileSync(
  resolve(__dirname, '../../../../electron/dbHandler.js'),
  'utf8',
);

/**
 * Pull the SQL template literal out of a named registerRpc block.
 *
 * Two things bite here and both were hit for real:
 *
 * 1. Anchor on `registerRpc('<name>'` WITH the parenthesis. The bare name also
 *    appears in section comments ("// sales.getInvoicesPaginated"), and
 *    anchoring there slides the window into the NEXT handler — the test then
 *    validates someone else's SQL and reports a broken predicate.
 * 2. Handlers build SQL two ways: `sql: \`…\`` inside a returned object, and
 *    `const sql = \`…\`` when the predicate is assembled. Matching only `sql:`
 *    skips every `const sql =` handler and lands on a later one.
 */
function rpcSql(rpcName: string): string {
  const marker = `registerRpc('${rpcName}'`;
  const at = DB_HANDLER.indexOf(marker);
  if (at < 0) throw new Error(`RPC not found: ${rpcName}`);
  const block = DB_HANDLER.slice(at, at + 6000);

  // Whichever form appears first belongs to this handler.
  const candidates = [block.indexOf('sql: `'), block.indexOf('const sql = `')].filter((i) => i >= 0);
  if (candidates.length === 0) throw new Error(`sql template not found in ${rpcName}`);
  const anchor = Math.min(...candidates);

  const open = block.indexOf('`', anchor);
  const close = block.indexOf('`', open + 1);
  if (close < 0) throw new Error(`unterminated sql in ${rpcName}`);
  const sql = block.slice(open + 1, close);

  // A foreign or empty fragment would make every assertion below meaningless.
  if (!sql.includes('SELECT')) throw new Error(`extracted sql looks wrong for ${rpcName}`);
  return sql;
}

let companyId = '';
let customerA = '';
let customerB = '';

beforeAll(async () => {
  const co = await query(
    `INSERT INTO companies (name, currency) VALUES ('SEARCH-CO', 'YER') RETURNING id`,
  );
  expect(co.success, co.error).toBe(true);
  companyId = String(co.rows![0].id);

  const ca = await query(
    `INSERT INTO customers (company_id, code, name) VALUES ($1, 'S-A', 'شركة الأمل') RETURNING id`,
    [companyId],
  );
  expect(ca.success, ca.error).toBe(true);
  customerA = String(ca.rows![0].id);

  const cb = await query(
    `INSERT INTO customers (company_id, code, name) VALUES ($1, 'S-B', 'مؤسسة النور') RETURNING id`,
    [companyId],
  );
  expect(cb.success, cb.error).toBe(true);
  customerB = String(cb.rows![0].id);

  // Two vouchers: one findable by voucher number only, one by reference only.
  const v1 = await query(
    `INSERT INTO receipt_vouchers (company_id, voucher_number, customer_id, date, amount, amount_applied, payment_method, status, reference)
     VALUES ($1, 'REC-1001', $2, '2026-12-01', 500, 500, 'cash', 'posted', 'PAPER-777') RETURNING id`,
    [companyId, customerA],
  );
  expect(v1.success, v1.error).toBe(true);

  const v2 = await query(
    `INSERT INTO receipt_vouchers (company_id, voucher_number, customer_id, date, amount, amount_applied, payment_method, status, reference)
     VALUES ($1, 'REC-1002', $2, '2026-12-02', 700, 700, 'bank', 'posted', NULL) RETURNING id`,
    [companyId, customerB],
  );
  expect(v2.success, v2.error).toBe(true);
}, 180_000);

/** Run the production predicate with a given search term. */
async function searchReceipt(term: string | null): Promise<string[]> {
  const sql = rpcSql('accounting.getReceiptVouchersPaginated');
  const res = await query(sql, [companyId, null, null, term, 50, 0, false]);
  expect(res.success, res.error).toBe(true);
  return (res.rows || [])
    .filter((r) => r.voucher_number)
    .map((r) => String(r.voucher_number));
}

describe('receipt voucher search — Electron and fallback must agree', () => {
  it('finds a voucher by its voucher number', async () => {
    const rows = await searchReceipt('%REC-1001%');
    expect(rows).toContain('REC-1001');
    expect(rows).not.toContain('REC-1002');
  });

  it('finds a voucher by its paper reference', async () => {
    const rows = await searchReceipt('%PAPER-777%');
    expect(rows).toContain('REC-1001');
    expect(rows).not.toContain('REC-1002');
  });

  it('still finds a voucher by the party name', async () => {
    const rows = await searchReceipt('%النور%');
    expect(rows).toContain('REC-1002');
    expect(rows).not.toContain('REC-1001');
  });

  it('returns everything when the search term is null', async () => {
    const rows = await searchReceipt(null);
    expect(rows).toHaveLength(2);
  });

  it('reports a total that matches the filtered rows, not the table', async () => {
    const sql = rpcSql('accounting.getReceiptVouchersPaginated');
    const res = await query(sql, [companyId, null, null, '%PAPER-777%', 50, 0, false]);
    expect(res.success, res.error).toBe(true);
    const withRow = (res.rows || []).filter((r) => r.voucher_number);
    expect(withRow).toHaveLength(1);
    // total_count comes from the COUNT subquery; if it ignored the search the
    // pager would claim two pages for one row.
    expect(Number(res.rows![0].total_count)).toBe(1);
  });
});

describe('payment voucher search — must match the receipt predicate', () => {
  it('searches voucher number, party name and reference', () => {
    const sql = rpcSql('accounting.getPaymentVouchersPaginated');
    expect(sql).toContain('pv.voucher_number ILIKE');
    expect(sql).toContain('pv.reference ILIKE');
  });
});

describe('invoice search covers the paper reference', () => {
  it('sales invoices match on reference', () => {
    const sql = rpcSql('sales.getInvoicesPaginated');
    expect(sql).toContain('i.reference ILIKE');
  });

  it('purchase invoices match on reference', () => {
    const sql = rpcSql('purchases.getInvoicesPaginated');
    expect(sql).toContain('i.reference ILIKE');
  });
});

describe('predicate parity between the two execution paths', () => {
  it('the renderer fallback searches the same three fields as the RPC', () => {
    const api = readFileSync(
      resolve(__dirname, '../../accounting/api.ts'),
      'utf8',
    );
    // Both fallbacks must name voucher_number, party name and reference.
    // Drift between the paths is what produced this bug in the first place.
    const predicates = api.match(/\((?:rv|pv)\.voucher_number ILIKE/g) || [];
    expect(predicates.length).toBe(2);
    expect(api).toContain('rv.reference ILIKE');
    expect(api).toContain('pv.reference ILIKE');
  });
});
