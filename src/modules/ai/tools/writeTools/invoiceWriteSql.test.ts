import { describe, it, expect, beforeAll, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { webcrypto } from 'node:crypto';

/**
 * REAL-ENGINE regression guard for the invoice write SQL.
 *
 * Why this file exists (2026-12-05 production break): every AI invoice and
 * voucher failed with "خطأ في قاعدة البيانات". Three defects stacked in the
 * P0-9 idempotency change (commit a3950bd) and NO test caught them, because
 * every existing test asserted on a MOCKED api call — it proved the tool called
 * `salesApi.createInvoice`, never that the SQL reaching Postgres is even
 * parseable.
 *
 * The three defects, each a distinct SQLSTATE:
 *   1. 42P01 `SELECT id FROM ins` — CTE named `inv`, re-read as `ins`.
 *   2. 42601 `LIMIT 1,lines_ins AS (…)` — the `WITH … LIMIT 1` was closed
 *      BEFORE the optional lines CTE was appended, so any invoice WITH lines
 *      produced `LIMIT #,#` (Postgres row-limit syntax). Every real invoice.
 *   3. 42P10 `ON CONFLICT (company_id, idempotency_key)` against a PARTIAL
 *      unique index (`WHERE idempotency_key IS NOT NULL`) — Postgres cannot
 *      infer a partial index as an arbiter unless the predicate is repeated.
 *
 * The SQL is EXTRACTED from electron/dbHandler.js, not re-typed here, so this
 * guard tracks production instead of drifting alongside it. Execution happens
 * on a real Postgres-compatible engine (PGlite).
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
  resolve(__dirname, '../../../../../electron/dbHandler.js'),
  'utf8',
);

interface SalesCte {
  head: string;
  linesCte: string;
  tail: string;
}

/**
 * Replay the exact string concatenation `sales.createInvoice`'s compose() does,
 * reading the shipped source. Plain string scanning (no regex over the SQL) so
 * escaping can never silently break the guard; a shape change throws loudly.
 */
function salesCreateInvoiceCte(): SalesCte {
  const start = DB_HANDLER.indexOf("registerRpc('sales.createInvoice'");
  if (start < 0) throw new Error('sales.createInvoice registration not found');
  const block = DB_HANDLER.slice(start, start + 8000);

  /** Grab the template literal that starts right after `anchor`, up to `` `; ``. */
  const templateAfter = (anchor: string): string => {
    const at = block.indexOf(anchor);
    if (at < 0) throw new Error(`anchor not found: ${anchor}`);
    const open = at + anchor.length;
    const close = block.indexOf('`;', open);
    if (close < 0) throw new Error(`unterminated template after: ${anchor}`);
    return block.slice(open, close);
  };

  const head = templateAfter('let sql = `');
  const linesCte = templateAfter('sql += `');
  // The tail is the LAST `sql += ` in the block (appended after the lines CTE).
  const tailAt = block.lastIndexOf('sql += `');
  if (tailAt < 0) throw new Error('terminal SELECT anchor not found');
  const tailOpen = tailAt + 'sql += `'.length;
  const tailClose = block.indexOf('`;', tailOpen);
  const tail = block.slice(tailOpen, tailClose);

  if (!head.startsWith('WITH inv AS (')) throw new Error(`unexpected CTE head: ${head.slice(0, 40)}`);
  if (!linesCte.startsWith(',lines_ins AS')) throw new Error(`unexpected lines CTE: ${linesCte.slice(0, 40)}`);
  if (!tail.includes(',ins AS') || !tail.includes('LIMIT 1')) {
    throw new Error(`unexpected terminal SELECT: ${tail.slice(0, 60)}`);
  }

  return { head, linesCte, tail };
}

describe('sales.createInvoice composed SQL (real engine)', () => {
  let companyId = '';
  let customerId = '';
  let productId = '';

  beforeAll(async () => {
    // setup.ts installs a non-UUID randomUUID; a real engine rejects it on uuid.
    Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });

    const co = await query(`INSERT INTO companies (name, currency) VALUES ($1, 'YER') RETURNING id`, [
      `AI-INV-SQL-${Date.now()}`,
    ]);
    expect(co.success, co.error).toBe(true);
    companyId = String(co.rows![0].id);

    const cu = await query(
      `INSERT INTO customers (company_id, code, name) VALUES ($1, 'WS-C1', 'عميل') RETURNING id`,
      [companyId],
    );
    customerId = String(cu.rows![0].id);

    const pr = await query(
      `INSERT INTO products (company_id, code, name_ar, cost_price, sale_price, is_active)
       VALUES ($1, 'WS-P1', 'صنف', 10, 100, true) RETURNING id`,
      [companyId],
    );
    productId = String(pr.rows![0].id);
  }, 180_000);

  /** Header params, in the exact order compose() pushes them. */
  function headerParams(invoiceNumber: string, idemKey: string | null): unknown[] {
    return [
      companyId, invoiceNumber, customerId, '2026-12-05', null,
      1000, 0, 0, 1000, 0, 'YER', 1, 1000, 0, 'draft', 'credit',
      null, null, null, null, null, idemKey,
    ];
  }

  it('parses and inserts with NO lines (no dangling CTE reference)', async () => {
    const { head, tail } = salesCreateInvoiceCte();
    const params = headerParams(`WS-NOLINE-${Date.now()}`, null);
    const res = await query(head + tail, params);
    expect(res.success, res.error).toBe(true);
    expect(res.rows).toHaveLength(1);
  });

  it('parses and inserts WITH lines (terminal SELECT must follow every CTE)', async () => {
    const { head, linesCte, tail } = salesCreateInvoiceCte();
    const params = headerParams(`WS-LINE-${Date.now()}`, null);
    const off = params.length;
    const row =
      `($${off + 1}::uuid, $${off + 2}::numeric, $${off + 3}::numeric, $${off + 4}::numeric, ` +
      `$${off + 5}::varchar, $${off + 6}::numeric, $${off + 7}::numeric, $${off + 8}::uuid, ` +
      `$${off + 9}::numeric, $${off + 10}::numeric)`;
    params.push(productId, 2, 100, 200, 'YER', 1, 200, null, 1, 2);

    // Replacer FUNCTION avoids `$`-pattern expansion in the replacement string
    // (the row is full of `$N::type` placeholders).
    const concreteLines = linesCte.replace(/\$\{lineValues\.join\([^}]*\)\}/, () => row);
    expect(concreteLines).not.toContain('${lineValues');

    const res = await query(head + concreteLines + tail, params);
    expect(res.success, res.error).toBe(true);

    const lines = await query(
      `SELECT quantity, unit_price, line_total, base_quantity, unit_cost FROM sales_invoice_lines
        WHERE invoice_id = $1::uuid`,
      [String(res.rows![0].id)],
    );
    expect(lines.success, lines.error).toBe(true);
    expect(lines.rows).toHaveLength(1);
    expect(Number(lines.rows![0].quantity)).toBe(2);
    expect(Number(lines.rows![0].base_quantity)).toBe(2);
    // cost snapshot resolved from products.cost_price inside the same statement
    expect(Number(lines.rows![0].unit_cost)).toBe(10);
  });

  it('repeats the partial-index predicate so ON CONFLICT resolves (42P10 guard)', () => {
    const { head } = salesCreateInvoiceCte();
    expect(head).toMatch(
      /ON CONFLICT \(company_id, idempotency_key\) WHERE idempotency_key IS NOT NULL DO NOTHING/,
    );
  });

  it('never closes the statement before the lines CTE (42601 guard)', () => {
    const { head, linesCte } = salesCreateInvoiceCte();
    expect(head).not.toMatch(/LIMIT\s+\d+/);
    expect(head).not.toMatch(/UNION ALL/);
    // The terminal SELECT lives in `tail`, i.e. after the lines CTE.
    expect(linesCte.trimStart().startsWith(',lines_ins AS')).toBe(true);
  });

  it('an idempotent retry returns the SAME invoice and never duplicates', async () => {
    const { head, linesCte, tail } = salesCreateInvoiceCte();
    const key = `ws-idem-${Date.now()}`;

    const build = (invoiceNumber: string) => {
      const params = headerParams(invoiceNumber, key);
      const off = params.length;
      const row =
        `($${off + 1}::uuid, $${off + 2}::numeric, $${off + 3}::numeric, $${off + 4}::numeric, ` +
        `$${off + 5}::varchar, $${off + 6}::numeric, $${off + 7}::numeric, $${off + 8}::uuid, ` +
        `$${off + 9}::numeric, $${off + 10}::numeric)`;
      params.push(productId, 1, 100, 100, 'YER', 1, 100, null, 1, 1);
      return { sql: head + linesCte.replace(/\$\{lineValues\.join\([^}]*\)\}/, () => row) + tail, params };
    };

    const first = build(`WS-IDEM-${Date.now()}`);
    const a = await query(first.sql, first.params);
    expect(a.success, a.error).toBe(true);

    // Same key, DIFFERENT invoice number — must resolve to the original row.
    const retry = build(`WS-IDEM-RETRY-${Date.now()}`);
    const b = await query(retry.sql, retry.params);
    expect(b.success, b.error).toBe(true);
    expect(String(b.rows![0].id)).toBe(String(a.rows![0].id));

    const count = await query(
      `SELECT COUNT(*)::int AS n FROM sales_invoices
        WHERE company_id = $1::uuid AND idempotency_key = $2::varchar`,
      [companyId, key],
    );
    expect(Number(count.rows![0].n)).toBe(1);
  });
});
