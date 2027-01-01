import { describe, it, expect, beforeAll, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { webcrypto } from 'node:crypto';

/**
 * REAL-ENGINE regression guard for the desktop (Electron) sales-return
 * posting snapshot RPCs.
 *
 * Production break (2027-01-01): posting ANY sales return on desktop —
 * from the screen or via the AI agent — failed with the generic
 * "Return not found or not in draft status". Root cause: the
 * `sales.getReturnForPostingSnapshot` compose() in electron/dbHandler.js
 * was copy-pasted from its purchases sibling and selected
 * `sr.supplier_id … supplier_name` from `sales_returns`, a table that has
 * `customer_id` instead. Postgres rejected the statement (42703), the RPC
 * returned success:false, and the renderer masked the real error behind
 * the not-found message. The web path (inline query) and every mocked
 * test stayed green; only the shipped desktop SQL was broken.
 *
 * The SQL is EXTRACTED from electron/dbHandler.js, not re-typed here, so
 * this guard tracks production instead of drifting alongside it.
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
  resolve(__dirname, '../../../electron/dbHandler.js'),
  'utf8',
);

/** Extract the compose() `sql:` template literal of a named registerRpc block. */
function rpcSql(channel: string): string {
  const start = DB_HANDLER.indexOf(`registerRpc('${channel}'`);
  if (start < 0) throw new Error(`${channel} registration not found`);
  const block = DB_HANDLER.slice(start, start + 3000);
  const anchor = 'sql: `';
  const open = block.indexOf(anchor);
  if (open < 0) throw new Error(`sql template not found after: ${channel}`);
  const sqlStart = open + anchor.length;
  const close = block.indexOf('`', sqlStart);
  if (close < 0) throw new Error(`unterminated sql template in: ${channel}`);
  return block.slice(sqlStart, close);
}

describe('sales return posting snapshot RPCs, as shipped in dbHandler.js (real engine)', () => {
  let companyId = '';
  let customerId = '';
  let productId = '';
  let returnId = '';
  let postedReturnId = '';

  beforeAll(async () => {
    Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
    const stamp = Date.now();

    const co = await query(`INSERT INTO companies (name, currency) VALUES ($1, 'YER') RETURNING id`, [
      `SRT-SNAP-${stamp}`,
    ]);
    expect(co.success, co.error).toBe(true);
    companyId = String(co.rows![0].id);

    const cu = await query(
      `INSERT INTO customers (company_id, code, name) VALUES ($1, $2, 'عميل المردود') RETURNING id`,
      [companyId, `SR-C-${stamp}`],
    );
    expect(cu.success, cu.error).toBe(true);
    customerId = String(cu.rows![0].id);

    const pr = await query(
      `INSERT INTO products (company_id, code, name_ar, cost_price, sale_price, is_active)
       VALUES ($1, $2, 'تمر', 10, 100, true) RETURNING id`,
      [companyId, `SR-P-${stamp}`],
    );
    expect(pr.success, pr.error).toBe(true);
    productId = String(pr.rows![0].id);

    const ret = await query(
      `INSERT INTO sales_returns (company_id, return_number, customer_id, date, subtotal, vat_amount, total_amount, status)
       VALUES ($1, $2, $3, '2026-12-01', 1500, 0, 1500, 'draft') RETURNING id`,
      [companyId, `SRT-${stamp}`, customerId],
    );
    expect(ret.success, ret.error).toBe(true);
    returnId = String(ret.rows![0].id);

    const posted = await query(
      `INSERT INTO sales_returns (company_id, return_number, customer_id, date, subtotal, vat_amount, total_amount, status)
       VALUES ($1, $2, $3, '2026-12-02', 700, 0, 700, 'posted') RETURNING id`,
      [companyId, `SRT-P-${stamp}`, customerId],
    );
    expect(posted.success, posted.error).toBe(true);
    postedReturnId = String(posted.rows![0].id);

    const line = await query(
      `INSERT INTO sales_return_lines (return_id, product_id, quantity, unit_price, line_total, base_quantity)
       VALUES ($1, $2, 15, 100, 1500, 15) RETURNING id`,
      [returnId, productId],
    );
    expect(line.success, line.error).toBe(true);
  }, 180_000);

  it('getReturnForPostingSnapshot executes against the real schema and returns the draft', async () => {
    const sql = rpcSql('sales.getReturnForPostingSnapshot');
    // compose() params order: [id, session companyId, 'draft']
    const res = await query(sql, [returnId, companyId, 'draft']);
    expect(res.success, res.error).toBe(true);
    expect(res.rows).toHaveLength(1);
    expect(String(res.rows![0].customer_id)).toBe(customerId);
    expect(String(res.rows![0].customer_name)).toBe('عميل المردود');
    expect(Number(res.rows![0].total_amount)).toBe(1500);
  });

  it('getReturnForPostingSnapshot returns no row for a non-draft return', async () => {
    const sql = rpcSql('sales.getReturnForPostingSnapshot');
    const res = await query(sql, [postedReturnId, companyId, 'draft']);
    expect(res.success, res.error).toBe(true);
    expect(res.rows).toHaveLength(0);
  });

  it('getReturnLinesForPosting executes and returns the base quantities', async () => {
    const sql = rpcSql('sales.getReturnLinesForPosting');
    // compose() params order: [id, session companyId]
    const res = await query(sql, [returnId, companyId]);
    expect(res.success, res.error).toBe(true);
    expect(res.rows).toHaveLength(1);
    expect(String(res.rows![0].product_id)).toBe(productId);
    expect(Number(res.rows![0].bq)).toBe(15);
  });
});
